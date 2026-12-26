'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { fixture, password } = require('../helpers/user-data-deletion-fixture');
const { openConversationStore } = require('../../src/infrastructure/persistence/conversations/conversation-store');
const { DIRECTORY, nameFor, createPersonalFiles } = require('../../src/infrastructure/persistence/conversations/personal-files');
const { createPersistencePrincipal } = require('../../src/core/security/persistence-principal');
const { deleteUserData, pendingDeletion } = require('../../src/infrastructure/data-maintenance/user-data-deletion');
const { acquireMaintenanceLock, recoverMaintenanceLock, RECOVERY_CONFIRMATION } = require('../../src/infrastructure/backup/maintenance-lock');

const linux = { skip: process.platform !== 'linux' };
const user = tenantId => createPersistencePrincipal({ tenantId, userId: 'person', role: 'user', sessionId: randomUUID() });
const a = user('tenant-a'), b = user('tenant-b');
const approve = { scope: { kind: 'tenant', tenantId: a.tenantId }, confirmation: 'DELETE:tenant-a', password };
const all = { scope: { kind: 'all' }, confirmation: 'DELETE:ALL', password };
const save = { kind: 'save', title: 'Note', input: 'Committed' };

const child = String.raw`
const fs = require('node:fs');
const { acquireMaintenanceLock } = require('./src/infrastructure/backup/maintenance-lock');
const { openConversationStore } = require('./src/infrastructure/persistence/conversations/conversation-store');
const { createPersistencePrincipal } = require('./src/core/security/persistence-principal');
const [repoRoot, engine, phase] = process.argv.slice(1);
const maintenanceLock = acquireMaintenanceLock({ repoRoot });
const store = openConversationStore({ engine, maintenanceLock, repoRoot, schemaVersion: 3 });
const p = createPersistencePrincipal({ tenantId: 'tenant-a', userId: 'person', role: 'user', sessionId: 's' });
const write = fs.writeFileSync;
const rename = fs.renameSync;
fs.writeFileSync = function (fd, ...args) {
  if (phase === 'partial' && typeof fd === 'number' &&
      fs.readlinkSync('/proc/self/fd/' + fd).includes('personal-workspaces-v1/')) {
    fs.writeSync(fd, Buffer.from([123, 34, 0xd8]));
    process.kill(process.pid, 'SIGKILL');
  }
  return write.call(this, fd, ...args);
};
fs.renameSync = function (from, to) {
  if (phase === 'rename' && from.includes('personal-workspaces-v1/') && from.includes('.json.tmp.'))
    process.kill(process.pid, 'SIGKILL');
  return rename.call(this, from, to);
};
store.workspace(p, { kind: 'save', title: 'Pending', input: 'Never committed' });
process.exit(8);
`;

function crash(site, phase) {
  const result = spawnSync(process.execPath, ['-e', child, site.repoRoot, site.config.persistenceMode, phase],
    { cwd: path.resolve(__dirname, '../..'), timeout: 20000, encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.signal, 'SIGKILL', result.stderr);
  const dir = path.join(site.agentDataDirectory, DIRECTORY);
  const temps = fs.readdirSync(dir).filter(n => n.startsWith(nameFor(a) + '.tmp.'));
  assert.equal(temps.length, 1);
  assert.throws(() => acquireMaintenanceLock({ repoRoot: site.repoRoot }), { code: 'BACKUP_MAINTENANCE_LOCK_STALE' });
  assert.ok(recoverMaintenanceLock({ repoRoot: site.repoRoot, confirmation: RECOVERY_CONFIRMATION,
    reason: 'Test interrupted workspace write' }).recovered);
  return path.join(dir, temps[0]);
}

function reopen(site) {
  const { repoRoot } = site;
  const maintenanceLock = acquireMaintenanceLock({ repoRoot });
  let store;
  try {
    store = openConversationStore({ repoRoot, maintenanceLock, engine: site.config.persistenceMode, schemaVersion: 3 });
    return store.workspace(a, { kind: 'files' }).items;
  } finally {
    store?.close();
    maintenanceLock.release();
  }
}

function setup(t, engine = 'json') {
  const site = fixture(t, engine);
  const f = createPersonalFiles(site.agentDataDirectory, () => {});
  const note = f(a, save).item;
  f(b, save);
  const dir = path.join(site.agentDataDirectory, DIRECTORY);
  return { site, note, dir, first: path.join(dir, nameFor(a)), other: path.join(dir, nameFor(b)) };
}

for (const engine of ['json', 'sqlite']) {
  for (const phase of ['partial', 'rename']) {
    test(engine + ' reopens the last committed workspace after SIGKILL at ' + phase, linux, t => {
      const { site, first, other, note } = setup(t, engine);
      const prior = [first, other].map(file => fs.readFileSync(file));
      const temp = crash(site, phase);
      assert.deepEqual(reopen(site).map(x => x.id), [note.id]);
      assert.equal(fs.existsSync(temp), false);
      assert.deepEqual([first, other].map(file => fs.readFileSync(file)), prior);
      assert.equal(reopen(site).length, 1);
    });
  }
  test(engine + ' authenticated deletion can be the first operation after a torn workspace write', linux, async t => {
    const { site, first, other } = setup(t, engine);
    const prior = fs.readFileSync(other);
    const temp = crash(site, 'partial');
    const foreignTemp = other + '.tmp.' + randomUUID();
    fs.writeFileSync(foreignTemp, prior, { mode: 0o600 });
    const result = await deleteUserData({ ...site, ...approve });
    assert.ok(result.verified);
    assert.equal(fs.existsSync(first), false);
    assert.equal(fs.existsSync(temp), false);
    assert.deepEqual(fs.readFileSync(other), prior);
    assert.deepEqual(fs.readFileSync(foreignTemp), prior);
  });
}

test('a complete first write can be deleted before the first successful rename', linux, async t => {
  const site = fixture(t);
  const temp = crash(site, 'rename');
  await deleteUserData({ ...site, ...approve });
  assert.equal(fs.existsSync(temp), false);
});

test('the installation owner can clear an interrupted first write without a final file', linux, async t => {
  const site = fixture(t);
  const temp = crash(site, 'partial');
  await assert.rejects(deleteUserData({ ...site, ...all, password: 'wrong' }), { code: 'BACKUP_OWNER_PASSWORD_REJECTED' });
  assert.ok(fs.existsSync(temp));
  assert.equal(pendingDeletion(site.config), false);
  await deleteUserData({ ...site, ...all });
  assert.equal(fs.existsSync(temp), false);
});

test('a failed audit preserves staging bytes, then an interrupted cleanup resumes from its journal', linux, async t => {
  const { site, first, other } = setup(t);
  const temp = crash(site, 'rename');
  const prior = fs.readFileSync(temp);
  const blocked = { record() { throw Error('test ledger full'); } };
  await assert.rejects(deleteUserData({ ...site, ...approve, actionAudit: blocked }), /test ledger full/);
  assert.deepEqual(fs.readFileSync(temp), prior);
  assert.equal(pendingDeletion(site.config), true);
  await assert.rejects(deleteUserData({ ...site, ...approve, resume: true,
    afterWrite(id) { if (id.endsWith(path.basename(temp))) throw Error('test interruption'); }
  }), /test interruption/);
  assert.equal(fs.existsSync(temp), false);
  assert.ok(fs.existsSync(first));
  assert.ok((await deleteUserData({ ...site, ...approve, resume: true })).verified);
  assert.equal(pendingDeletion(site.config), false);
  assert.equal(fs.existsSync(first), false);
  assert.ok(fs.existsSync(other));
});

test('suspicious staging blocks removal, but preserves access to the committed workspace', linux, async t => {
  const { site, dir, first, other, note } = setup(t);
  const temp = first + '.tmp.' + randomUUID();
  fs.writeFileSync(temp, 'partial', { mode: 0o600 });
  for (const type of ['bad-uuid', 'wrong-version', 'symlink', 'hardlink', 'mode', 'directory', 'oversize']) {
    const suffix = type === 'bad-uuid' ? 'unfinished' : type === 'wrong-version' ?
      '22222222-aaaa-1bbb-8888-eeeeeeeeeeee' : randomUUID();
    const invalid = first + '.tmp.' + suffix;
    if (type === 'symlink') fs.symlinkSync(first, invalid);
    else if (type === 'hardlink') fs.linkSync(other, invalid);
    else if (type === 'directory') fs.mkdirSync(invalid, { mode: 0o700 });
    else {
      fs.writeFileSync(invalid, 'x', { mode: 0o600 });
      if (type === 'mode') fs.chmodSync(invalid, 0o644);
      if (type === 'oversize') fs.truncateSync(invalid, 512 * 1024 + 1);
    }
    await assert.rejects(deleteUserData({ ...site, ...all }));
    assert.equal(pendingDeletion(site.config), false);
    assert.deepEqual(reopen(site).map(item => item.id), [note.id]);
    assert.ok(fs.existsSync(temp));
    assert.ok(fs.existsSync(invalid));
    assert.equal(fs.readdirSync(dir).length, 4);
    if (type === 'directory') fs.rmdirSync(invalid);
    else fs.unlinkSync(invalid);
  }
});

test('a torn first save requires normal Runtime recovery when tenant ownership cannot be proved', linux, async t => {
  const site = fixture(t);
  const temp = crash(site, 'partial');
  await assert.rejects(deleteUserData({ ...site, ...approve }), { code: 'DATA_DELETE_RECOVERY_REQUIRED' });
  assert.ok(fs.existsSync(temp));
  assert.equal(pendingDeletion(site.config), false);
  assert.deepEqual(reopen(site), []);
  assert.equal(fs.existsSync(temp), false);
  assert.ok((await deleteUserData({ ...site, ...approve })).verified);
});

test('a staging file replaced after the audit is preserved even when it has the same bytes', linux, async t => {
  const { site, first } = setup(t);
  const temp = crash(site, 'rename');
  const original = fs.readFileSync(temp);
  const actionAudit = { async record(event) {
    if (event.type === 'data.deletion.started') {
      fs.writeFileSync(temp + '.replacement', original, { mode: 0o600 });
      fs.renameSync(temp + '.replacement', temp);
    }
  } };
  await assert.rejects(deleteUserData({ ...site, ...approve, actionAudit }), { code: 'DATA_DELETE_PLAN_DIVERGED' });
  assert.ok(fs.existsSync(first));
  assert.deepEqual(fs.readFileSync(temp), original);
  assert.equal(pendingDeletion(site.config), true);
});

test('a partial deletion cannot ignore changed staging bytes or a new temp on resume', linux, async t => {
  const { site, first, other } = setup(t);
  const temp = crash(site, 'rename');
  const prior = fs.readFileSync(temp);
  const actionAudit = { record() { throw Error('delayed audit'); } };
  await assert.rejects(deleteUserData({ ...site, ...approve, actionAudit }), /delayed audit/);
  fs.writeFileSync(temp, 'changed');
  const retry = () => deleteUserData({ ...site, ...approve, resume: true });
  await assert.rejects(retry(), { code: 'DATA_DELETE_PLAN_DIVERGED' });
  fs.writeFileSync(temp, prior);
  const next = other + '.tmp.' + randomUUID();
  fs.writeFileSync(next, 'truncated', { mode: 0o600 });
  await assert.rejects(retry(), { code: 'DATA_DELETE_PLAN_DIVERGED' });
  assert.ok([first, other, temp, next].every(file => fs.existsSync(file)));
});

test('an active Runtime excludes maintenance and a revoked lock cannot clean the workspace', linux, async t => {
  const { site, first } = setup(t);
  const maintenanceLock = acquireMaintenanceLock({ repoRoot: site.repoRoot });
  let store;
  const temp = first + '.tmp.' + randomUUID();
  fs.writeFileSync(temp, 'in flight', { mode: 0o600 });
  try {
    store = openConversationStore({ repoRoot: site.repoRoot, engine: 'json', maintenanceLock, schemaVersion: 3 });
    await assert.rejects(deleteUserData({ ...site, ...all }), { code: 'BACKUP_IN_PROGRESS' });
    assert.ok(fs.existsSync(temp));
    maintenanceLock.release();
    assert.throws(() => store.workspace(a, { kind: 'files' }));
    assert.ok(fs.existsSync(temp));
  } finally {
    store?.close();
    maintenanceLock.release();
  }
});

test('tenant deletion refuses a complete staging record inconsistent with its committed sibling', linux, async t => {
  const { site, first, other } = setup(t);
  const temp = first + '.tmp.' + randomUUID();
  fs.copyFileSync(other, temp);
  await assert.rejects(deleteUserData({ ...site, ...approve }), { code: 'DATA_DELETE_OWNERSHIP_UNPROVEN' });
  assert.equal(pendingDeletion(site.config), false);
  assert.deepEqual(fs.readFileSync(temp), fs.readFileSync(other));
  assert.ok(fs.existsSync(first));
  assert.equal(site.read(site.ownerDataRoot, 'owner.json').sessions.length, 1);
});

for (const engine of ['json', 'sqlite']) {
  test(engine + ' recovers only the verified account, once per owner under the same lock', linux, t => {
    const { site, first, other, dir } = setup(t, engine);
    const sameTenant = createPersistencePrincipal({
      tenantId: a.tenantId, userId: 'someone-else', role: 'user', sessionId: randomUUID()
    });
    const accounts = [a, b, sameTenant];
    const paths = [first, other, path.join(dir, nameFor(sameTenant))];
    const temps = paths.map(file => file + '.tmp.' + randomUUID());
    temps.forEach((file, i) => fs.writeFileSync(file, 'torn-' + i, { mode: 0o600 }));
    const maintenanceLock = acquireMaintenanceLock({ repoRoot: site.repoRoot });
    let store;
    try {
      store = openConversationStore({ repoRoot: site.repoRoot, maintenanceLock, engine, schemaVersion: 3 });
      for (const i of [0, 1, 2]) {
        const result = store.workspace(accounts[i], { kind: 'files' });
        assert.equal(result.status, 200);
        assert.equal(fs.existsSync(temps[i]), false);
        for (let j = i + 1; j < accounts.length; j++)
          assert.equal(fs.readFileSync(temps[j], 'utf8'), 'torn-' + j);
        // A new file was not in the original crash snapshot.
        fs.writeFileSync(temps[i], 'later', { mode: 0o600 });
        assert.equal(store.workspace(accounts[i], save).status, 200);
      }
      for (const file of temps) assert.equal(fs.readFileSync(file, 'utf8'), 'later');
    } finally {
      store?.close();
      maintenanceLock.release();
    }
  });

  test(engine + ' an unrelated unsafe file cannot block another workspace or be followed during recovery', linux, async t => {
    const { site, note, first, other } = setup(t, engine);
    const aTemp = first + '.tmp.' + randomUUID(), bTemp = other + '.tmp.' + randomUUID();
    const original = fs.readFileSync(first);
    fs.writeFileSync(aTemp, 'partial', { mode: 0o600 });
    fs.symlinkSync(first, bTemp);
    const probe = fs.lstatSync;
    let foreignInspections = 0;
    const intercepted = t.mock.method(fs, 'lstatSync', function (name, options) {
      if (name === bTemp) foreignInspections++;
      return probe.call(this, name, options);
    });
    try {
      assert.deepEqual(reopen(site).map(item => item.id), [note.id]);
      assert.equal(foreignInspections, 0);
    } finally { intercepted.mock.restore(); }
    assert.equal(fs.existsSync(aTemp), false);
    assert.ok(fs.lstatSync(bTemp).isSymbolicLink());
    assert.deepEqual(fs.readFileSync(first), original);
    await assert.rejects(deleteUserData({ ...site, ...all }), error => {
      assert.equal(error.code, 'DATA_DELETE_RECORD_INVALID');
      assert.ok(error.message.includes(path.basename(bTemp)));
      assert.ok(!error.message.includes(first));
      return true;
    });
    assert.equal(pendingDeletion(site.config), false);
  });
}

test('unexpected filenames are escaped for the authenticated local operator only', linux, async t => {
  const { site, first, note, dir } = setup(t);
  const unknown = 'problem\n\u001b[2J\u202e.txt';
  const target = path.join(dir, unknown);
  fs.writeFileSync(target, 'preserve', { mode: 0o600 });
  const prior = fs.readFileSync(first);
  assert.deepEqual(reopen(site).map(item => item.id), [note.id]);
  await assert.rejects(deleteUserData({ ...site, ...all, password: 'wrong' }), error => {
    assert.equal(error.code, 'BACKUP_OWNER_PASSWORD_REJECTED');
    assert.doesNotMatch(error.message, /problem/);
    return true;
  });
  await assert.rejects(deleteUserData({ ...site, ...all }), error => {
    assert.equal(error.code, 'DATA_DELETE_RECOVERY_REQUIRED');
    assert.ok(error.message.includes(encodeURIComponent(unknown)));
    assert.doesNotMatch(error.message, /[\r\n\u001b\u202e]/);
    assert.ok(!error.message.includes(dir));
    return true;
  });
  assert.equal(pendingDeletion(site.config), false);
  assert.equal(fs.readFileSync(target, 'utf8'), 'preserve');
  assert.deepEqual(fs.readFileSync(first), prior);
});

test('non-UTF-8 directory entries have unambiguous local diagnostics and never become a path', linux, async t => {
  const { site, note, dir } = setup(t);
  const leaf = Buffer.from([0xff, 0x2e, 0x1b, 0x0a]);
  const file = Buffer.concat([Buffer.from(dir + '/'), leaf]);
  fs.writeFileSync(file, 'preserved', { mode: 0o600 });
  assert.deepEqual(reopen(site).map(item => item.id), [note.id]);
  await assert.rejects(deleteUserData({ ...site, ...all }), error => {
    assert.equal(error.code, 'DATA_DELETE_RECOVERY_REQUIRED');
    assert.ok(error.message.endsWith(leaf.toString('hex')));
    return true;
  });
  assert.equal(fs.readFileSync(file, 'utf8'), 'preserved');
  assert.equal(pendingDeletion(site.config), false);
});

test('suspicious staging never bypasses committed file validation or changes a link target', linux, t => {
  const { site, first, other } = setup(t);
  const before = fs.readFileSync(other);
  const bad = first + '.tmp.' + randomUUID();
  fs.symlinkSync(other, bad);
  fs.unlinkSync(first);
  fs.symlinkSync(other, first);
  assert.throws(() => reopen(site), { code: 'CONVERSATION_STORAGE_UNAVAILABLE' });
  assert.ok(fs.lstatSync(bad).isSymbolicLink());
  assert.ok(fs.lstatSync(first).isSymbolicLink());
  assert.deepEqual(fs.readFileSync(other), before);
});

test('a changed candidate between initial inspection and cleanup stops recovery without unlink', linux, t => {
  const { site, first } = setup(t);
  const temp = first + '.tmp.' + randomUUID();
  fs.writeFileSync(temp, 'abandoned', { mode: 0o600 });
  const original = fs.lstatSync;
  let swapped = false;
  const mock = t.mock.method(fs, 'lstatSync', function (name, options) {
    const stat = original.call(this, name, options);
    if (name === temp && !swapped) {
      swapped = true;
      fs.renameSync(temp, temp + '.kept');
      fs.writeFileSync(temp, 'unrelated', { mode: 0o600 });
    }
    return stat;
  });
  try {
    assert.throws(() => reopen(site), { code: 'CONVERSATION_STORAGE_UNAVAILABLE' });
    assert.equal(swapped, true);
    assert.equal(fs.readFileSync(temp, 'utf8'), 'unrelated');
    assert.equal(fs.readFileSync(temp + '.kept', 'utf8'), 'abandoned');
  } finally { mock.mock.restore(); }
});

for (const engine of ['json', 'sqlite']) {
  test(engine + ' a staging name lost before its first inspection does not block the account', linux, t => {
    const { site, first, note } = setup(t, engine);
    const original = fs.readFileSync(first);
    const gone = first + '.tmp.' + randomUUID(), remaining = first + '.tmp.' + randomUUID();
    for (const temp of [gone, remaining]) fs.writeFileSync(temp, 'torn', { mode: 0o600 });
    const maintenanceLock = acquireMaintenanceLock({ repoRoot: site.repoRoot });
    let store;
    try {
      store = openConversationStore({ repoRoot: site.repoRoot, maintenanceLock, engine, schemaVersion: 3 });
      assert.equal(store.workspace(b, { kind: 'files' }).status, 200);
      fs.unlinkSync(gone);
      const files = () => store.workspace(a, { kind: 'files' }).items.map(item => item.id);
      assert.deepEqual(files(), [note.id]);
      assert.equal(fs.existsSync(remaining), false);
      fs.writeFileSync(gone, 'new write', { mode: 0o600 });
      assert.deepEqual(files(), [note.id]);
      assert.equal(fs.readFileSync(gone, 'utf8'), 'new write');
      assert.deepEqual(fs.readFileSync(first), original);
    } finally {
      store?.close();
      maintenanceLock.release();
    }
  });
}

test('loss after staging inspection still stops recovery before unlink', linux, t => {
  const { site, first } = setup(t);
  const temp = first + '.tmp.' + randomUUID();
  fs.writeFileSync(temp, 'torn', { mode: 0o600 });
  const original = fs.lstatSync;
  const probe = t.mock.method(fs, 'lstatSync', function (file, options) {
    const stat = original.call(this, file, options);
    if (file === temp && stat) fs.renameSync(temp, temp + '.moved');
    return stat;
  });
  try {
    assert.throws(() => reopen(site), { code: 'CONVERSATION_STORAGE_UNAVAILABLE' });
    assert.equal(fs.readFileSync(temp + '.moved', 'utf8'), 'torn');
  } finally { probe.mock.restore(); }
});
