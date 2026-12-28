'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const createPersistence = require('../../../../src/infrastructure/persistence/persistence-factory');
const { acquireMaintenanceLock } = require('../../../../src/infrastructure/backup/maintenance-lock');
const { cases, permit, setup } = require('../../../helpers/reservation-writer-cases');

const linux = { skip: process.platform !== 'linux' };
function local(kind) {
  return (t, generation) => {
    const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-writer-'));

    const maintenanceLock = acquireMaintenanceLock({ repoRoot });

    const agentDataDirectory = path.join(repoRoot, 'data', 'agent');
    const service = createPersistence({ persistenceMode: kind, agentDataDirectory });
    t.after(async () => {
      await service.close();
      maintenanceLock.release();
      fs.rmSync(repoRoot, { recursive: true, force: true });
    });
    const { idempotency: repo, db } = service.adapter;
    const source = { ...generation, kind, repoRoot, maintenanceLock, repo, db,
      filePath: repo.filePath, maxBytes: 1024 * 1024 };
    return { repo, source, authorize: request => permit(generation, request) };
  };
}

if (process.platform === 'linux') for (const kind of ['json', 'sqlite']) {
  cases(kind, local(kind));
  test(kind + ' / lost runtime lock and competing maintenance', async t => {
    const f = await setup(t, local(kind));
    const w = f.writer();
    const { claim } = await w.begin();
    const { repoRoot, maintenanceLock } = f.source;
    assert.throws(() => acquireMaintenanceLock({ repoRoot, kind: 'maintenance' }));
    maintenanceLock.release();
    const repair = acquireMaintenanceLock({ repoRoot, kind: 'maintenance' });
    try {
      assert.equal((await w.dispatch(claim)).kind, 'unconfirmed');
      assert.equal((await f.row()).revision, 1);
    } finally { repair.release(); }
  });
  test(kind + ' / directory replacement is rejected even if the lock file is retained', async t => {
    const f = await setup(t, local(kind));
    const w = f.writer();
    const { claim } = await w.begin();
    const dir = path.join(f.source.repoRoot, 'data', 'agent');
    fs.renameSync(dir, dir + '-old');
    fs.mkdirSync(dir, { mode: 0o700 });
    for (const file of fs.readdirSync(dir + '-old')) fs.renameSync(path.join(dir + '-old', file), path.join(dir, file));
    assert.equal((await w.dispatch(claim)).kind, 'unconfirmed');
    assert.equal((await f.row()).revision, 1);
  });
}

test('JSON / failed directory sync is never a success acknowledgement', linux, async t => {
  const f = await setup(t, local('json'));
  const w = f.writer();
  const { claim } = await w.begin();
  const sync = fs.fsyncSync;
  t.mock.method(fs, 'fsyncSync', fd => {
    if (fs.fstatSync(fd).isDirectory()) throw Error('sync');
    return sync(fd);
  });
  assert.deepEqual(await w.dispatch(claim), { kind: 'unconfirmed', retryable: false });
  t.mock.restoreAll();
  assert.equal((await w.begin()).kind, 'exists');
});

test('JSON / refuses to rewrite ambiguous or truncated storage', linux, async t => {
  const f = await setup(t, local('json'));
  const w = f.writer();
  for (const raw of ['', 'null', '{"x":1,"x":2}', '{"other":{"revision":1.00000000000000001}}']) {
    fs.writeFileSync(f.repo.filePath, raw);
    assert.equal((await w.begin()).kind, 'unconfirmed');
    assert.equal(fs.readFileSync(f.repo.filePath, 'utf8'), raw);
  }
});

const { spawnSync } = require('node:child_process');
const { recoverMaintenanceLock, RECOVERY_CONFIRMATION } = require('../../../../src/infrastructure/backup/maintenance-lock');

for (const kind of ['json', 'sqlite']) {
  for (const cut of ['before', 'after']) {
    test(kind + ' / process dies ' + cut + ' dispatch commit, recovery can only settle', linux, async t => {
      const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-dead-'));
      const f = await setup(t, (_, generation) => {
        const worker = require.resolve('../../../helpers/reservation-writer-process');
        const child = spawnSync(process.execPath, [worker, kind, repoRoot, generation.epoch, cut], { timeout: 15000 });
        assert.equal(child.signal, 'SIGKILL', child.stderr.toString());
        assert.throws(() => acquireMaintenanceLock({ repoRoot }));
        recoverMaintenanceLock({ repoRoot, confirmation: RECOVERY_CONFIRMATION, reason: 'dead test worker' });
        const maintenanceLock = acquireMaintenanceLock({ repoRoot });
        const service = createPersistence({ persistenceMode: kind, agentDataDirectory: path.join(repoRoot, 'data', 'agent') });
        const { idempotency: repo, db } = service.adapter;
        t.after(async () => {
          await service.close();
          maintenanceLock.release();
          fs.rmSync(repoRoot, { recursive: true, force: true });
        });
        return { repo, source: { ...generation, kind, repoRoot, maintenanceLock, repo, db,
          filePath: repo.filePath, maxBytes: 1024 * 1024 }, authorize: request => permit(generation, request) };
      });
      const row = await f.row();
      assert.equal(row.revision, cut === 'before' ? 1 : 2);
      const old = await f.read();
      assert.ok(old.stamp.endsWith(':' + row.revision));
      assert.deepEqual(await f.writer().begin(), { kind: 'exists' });
      const next = f.writer({ executorId: 'recovery' });
      const target = { id: row.id, revision: row.revision };
      assert.equal((await next.takeover(target)).kind, 'denied');
      f.generation.settlement = { action: 'fail', code: 'TOOL_FAILED' };
      const taken = await next.takeover(target);
      assert.equal(taken.kind, 'committed');
      assert.notEqual((await f.read()).stamp, old.stamp);
      assert.equal((await next.dispatch(taken.claim)).kind, 'conflict');
      assert.equal((await next.fail(taken.claim, 'TOOL_FAILED')).kind, 'committed');
      assert.equal((await f.row()).revision, row.revision + 2);
    });
  }
}

test('independent JSON initialization restricts owned directory, refuses shared directory', linux, t => {
  const { initializeReservationJson } = require('../../../../src/infrastructure/execution/project-reservation-local');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-init-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'data', 'agent');
  fs.mkdirSync(dir, { recursive: true, mode: 0o755 });
  const repo = initializeReservationJson(root);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(repo.filePath).mode & 0o777, 0o600);
  fs.chmodSync(dir, 0o777);
  assert.throws(() => initializeReservationJson(root));
  assert.equal(fs.statSync(dir).mode & 0o777, 0o777);
});

test('JSON / record changed elsewhere is preserved and missing storage is never recreated', linux, async t => {
  const f = await setup(t, local('json'));
  const w = f.writer();
  const { claim } = await w.begin();
  const other = { key: 'other', flag: true, status: 'completed', revision: 33 };
  f.repo.withLock(() => f.repo.write({ ...f.repo.read(), other }));
  const sent = await w.dispatch(claim);
  assert.equal(sent.kind, 'committed');
  assert.deepEqual(f.repo.read().other, other);
  fs.unlinkSync(f.repo.filePath);
  assert.equal((await w.fail(sent.claim, 'TOOL_FAILED')).kind, 'unconfirmed');
  assert.equal(fs.existsSync(f.repo.filePath), false);
});

test('SQLite / no acknowledgement before commit, no acceptance of zero or excessive row counts', linux, async t => {
  const f = await setup(t, local('sqlite'));
  const w = f.writer();
  const { claim } = await w.begin();
  const { db } = f.source;
  const run = db.run.bind(db);
  t.mock.method(db, 'run', () => ({ changes: 0 }));
  assert.equal((await w.dispatch(claim)).kind, 'conflict');
  t.mock.restoreAll();
  t.mock.method(db, 'run', (...args) => { run(...args); return { changes: 2 }; });
  assert.equal((await w.dispatch(claim)).kind, 'unconfirmed');
  assert.equal((await f.row()).revision, 1);
});

for (const kind of ['json', 'sqlite']) {
  test(kind + ' / no false death from an unknown namespace, host or numeric start time', linux, async t => {
    const f = await setup(t, local(kind));
    const w = f.writer();
    await w.begin();
    const row = await f.row();
    const next = f.writer({ executorId: 'recovery' });
    const target = { id: row.id, revision: 1 };
    f.generation.settlement = { action: 'fail', code: 'TOOL_FAILED' };
    const save = proof => {
      const record = { ...row, owner: { ...row.owner, proof } };
      if (kind === 'json') f.repo.withLock(() => f.repo.write({ [row.key]: record }));
      else f.source.db.run('UPDATE idempotency SET payload=?', [JSON.stringify(record)]);
    };
    const { proof } = row.owner;
    for (const changed of [{ host: 'other' }, { pidNamespace: 'pid:[0]' },
      { startTime: Number(proof.startTime) }, { startTime: '0' + proof.startTime }]) {
      save({ ...proof, ...changed });
      assert.equal((await next.takeover(target)).kind, 'denied');
    }
    save({ ...proof, startTime: String(Number(proof.startTime) + 1) });
    assert.equal((await next.takeover(target)).kind, 'committed');
  });
}

test('JSON / uncertain dispatch cannot be tried again even if publication failed', linux, async t => {
  const f = await setup(t, local('json'));
  const w = f.writer();
  const { claim } = await w.begin();
  t.mock.method(fs, 'renameSync', () => { throw Error('before publish'); });
  assert.equal((await w.dispatch(claim)).kind, 'unconfirmed');
  t.mock.restoreAll();
  assert.equal((await w.dispatch(claim)).kind, 'unconfirmed');
  assert.equal((await f.row()).revision, 1);
});
