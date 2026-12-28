'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { reservationCases, fixture } = require('../../../helpers/project-reservation-cases');
const createPersistence = require('../../../../src/infrastructure/persistence/persistence-factory');
const Repository = require('../../../../src/infrastructure/persistence/json/idempotency.repository');

function jsonStore(t, root, key) {
  const persistence = createPersistence({ persistenceMode: 'json', agentDataDirectory: path.join(root, 'agent') });
  t.after(() => persistence.close());
  const repo = persistence.adapter.idempotency;
  return { repo, source: { kind: 'json', filePath: repo.filePath, maxBytes: 65536 },
    put: row => repo.write({ [key.operationId]: row }), remove: () => repo.write({}) };
}

function sqliteStore(t, root, key) {
  const persistence = createPersistence({ persistenceMode: 'sqlite', databaseFile: path.join(root, 'data.db') });
  t.after(() => persistence.close());
  const { db } = persistence.adapter;
  return { source: { kind: 'sqlite', db },
    put: row => db.run('INSERT OR REPLACE INTO idempotency(key,payload,status,updated_at) VALUES(?,?,?,?)',
      [key.operationId, JSON.stringify(row), row.status, 'fixture']),
    remove: () => db.run('DELETE FROM idempotency WHERE key=?', [key.operationId]) };
}

if (process.platform === 'linux') reservationCases('JSON', jsonStore);
reservationCases('SQLite', sqliteStore);
const linux = { skip: process.platform !== 'linux' };

test('JSON reads no legacy API, creates nothing, and distinguishes absent key from file faults', linux, async t => {
  const f = await fixture(t, jsonStore);
  const { filePath } = f.store.source;
  const before = fs.readFileSync(filePath);
  const open = fs.openSync;
  const seen = [];
  for (const key of ['ensureStorage', 'read', 'withLock', 'write']) {
    t.mock.method(Repository.prototype, key, () => assert.fail(key));
  }
  t.mock.method(fs, 'openSync', (name, flags, ...args) => {
    seen.push(flags);
    return open(name, flags, ...args);
  });
  assert.ok(await f.read(f.key));
  assert.ok(seen.length > 0);
  for (const flags of seen) {
    assert.ok(flags & fs.constants.O_NOFOLLOW);
    assert.equal(flags & (fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_WRONLY), 0);
  }
  t.mock.restoreAll();
  assert.deepEqual(fs.readFileSync(filePath), before);
  for (const maxBytes of [undefined, 0, before.length - 1]) {
    f.store.source.maxBytes = maxBytes;
    await assert.rejects(f.read(f.key), /Reservation unavailable/);
  }
  f.store.source.maxBytes = 65536;
  for (const raw of ['', '  ', '{', '[]', 'null', Buffer.from([255]), JSON.stringify(JSON.parse(before)).replace('"revision":1', '"revision":1.00000000000000001')]) {
    fs.writeFileSync(filePath, raw);
    await assert.rejects(f.read(f.key), /Reservation unavailable/);
  }
  fs.unlinkSync(filePath);
  await assert.rejects(f.read(f.key), /Reservation unavailable/);
  assert.equal(fs.existsSync(filePath), false);
  fs.writeFileSync(filePath + '.other', before, { mode: 0o600 });
  fs.symlinkSync(filePath + '.other', filePath);
  await assert.rejects(f.read(f.key), /Reservation unavailable/);
});

test('a changed control record during a missing-row lookup is a source fault', linux, async t => {
  const f = await fixture(t, jsonStore);
  f.store.remove();
  let reads = 0;
  const readGeneration = () => {
    if (++reads === 2) f.generation.epoch = randomUUID();
    return f.generation;
  };
  await assert.rejects(f.bind({ readGeneration })(f.key), /Reservation unavailable/);
  assert.equal(reads, 2);
});

test('SQLite refuses an ambient transaction, column disagreement and rounded revisions', async t => {
  const f = await fixture(t, sqliteStore);
  const { db } = f.store.source;
  db.exec('BEGIN');
  try { await assert.rejects(f.read(f.key), /Reservation unavailable/); }
  finally { db.exec('ROLLBACK'); }
  db.run("UPDATE idempotency SET status='failed'");
  await assert.rejects(f.read(f.key), /Reservation unavailable/);
  db.run("UPDATE idempotency SET status='running', payload=?", [
    JSON.stringify(f.row).replace('"revision":1', '"revision":1.00000000000000001')]);
  await assert.rejects(f.read(f.key), /Reservation unavailable/);
});

test('an unrelated JSON reservation leaves the stamp intact across a fresh handle', linux, async t => {
  const f = await fixture(t, jsonStore);
  const { filePath } = f.store.source;
  const first = await f.read(f.key);
  const repo = new Repository(filePath);
  repo.begin({ ...f.binding, operationId: '0'.repeat(64) });
  const rebound = f.bind({ currentSource: () => ({ ...f.options.currentSource(), filePath: repo.filePath }) });
  assert.deepEqual(await rebound(f.key), first);
  const replay = repo.begin({ ...f.binding, operationId: f.key.operationId });
  assert.equal(replay.created, false);
  assert.equal(replay.record.revision, 1);
});

test('SQLite reads the same committed revision after closing and reopening storage', async t => {
  const f = await fixture(t, sqliteStore);
  const first = await f.read(f.key);
  const { db } = f.store.source;
  const filePath = db.filePath;
  db.close();
  await assert.rejects(f.read(f.key), /Reservation unavailable/);
  const next = createPersistence({ persistenceMode: 'sqlite', databaseFile: filePath });
  t.after(() => next.close());
  f.store.source.db = next.adapter.db;
  assert.deepEqual(await f.bind()(f.key), first);
});

test('an explicit local request cannot borrow a missing tenant from a legacy JSON row', linux, async t => {
  const f = await fixture(t, jsonStore);
  const { createPersistencePrincipal } = require('../../../../src/core/security/persistence-principal');
  const scope = { ...f.options.scope, tenantId: 'local' };
  const principal = createPersistencePrincipal({ ...f.options.principal, tenantId: 'local' });
  const read = f.bind({ scope, principal });
  const key = Object.freeze({ ...f.key, tenantId: 'local' });
  f.store.put({ ...f.row, tenantId: undefined });
  assert.equal(await read(key), null);
  f.store.put({ ...f.row, tenantId: 'local' });
  assert.ok(await read(key));
});

test('JSON factory secures new and preexisting directories before the read-only port runs', linux, async t => {
  for (const existing of [false, true]) {
    const f = await fixture(t, (testContext, root, key) => {
      const directory = path.join(root, 'agent');
      if (existing) {
        fs.mkdirSync(directory, { recursive: true });
        fs.chmodSync(directory, 0o755);
      }
      const store = jsonStore(testContext, root, key);
      assert.equal(store.source.filePath, path.join(directory, 'idempotency.json'));
      return store;
    });
    const { filePath } = f.store.source;
    const directory = path.dirname(filePath);
    const mode = name => fs.statSync(name).mode & 0o7777;
    assert.equal(mode(directory), 0o700);
    assert.equal(mode(filePath), 0o600);
    assert.ok(await f.read(f.key));
    fs.chmodSync(directory, 0o755);
    await assert.rejects(f.read(f.key), /Reservation unavailable/);
    assert.equal(mode(directory), 0o755);
  }
});

test('a real legacy JSON claim stays unchanged and blocks a second begin after a denied read', linux, async t => {
  const f = await fixture(t, jsonStore);
  const { repo } = f.store;
  f.store.remove();
  const claim = repo.begin(f.binding);
  assert.equal(claim.created, true);
  assert.equal(Object.hasOwn(claim.record, 'revision'), false);
  const bytes = fs.readFileSync(repo.filePath);
  assert.equal(await f.read(f.key), null);
  assert.deepEqual(fs.readFileSync(repo.filePath), bytes);
  const replay = repo.begin(f.binding);
  assert.equal(replay.created, false);
  assert.equal(replay.record.id, claim.record.id);
});
