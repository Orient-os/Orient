'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const Store = require('../../../../src/infrastructure/execution/project-operation-receipt-store');
const Lock = require('../../../../src/infrastructure/execution/workspace-mutation-lock');

const hash = value => createHash('sha256').update(value).digest('hex');
const jsonHash = value => hash(JSON.stringify(value));
const stamp = 'r1:40310c1b-8967-4bd4-b58b-2270c92b855b:21bc22c6-7a00-4403-a94e-813b938754d0:1';
const denied = { kind: 'identity_denied' };
const unavailable = { kind: 'reader_unavailable' };
const noIdentity = { kind: 'identity_unavailable' };
const absent = { state: 'absent' };
const rejected = reason => ({ state: 'rejected', reason });
const present = { state: 'present', version: 1, legacy: false, record: 'verified', count: 2 };
const pending = { state: 'present', version: 3, legacy: false, record: 'pending', count: 2, metadata: 'unconfirmed' };
const report = (receipt = present, intent = pending, relation = 'matched') =>
  ({ kind: 'evidence_report', receipt, intent, relation });
const save = (file, value) => fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
const linux = { skip: process.platform !== 'linux' };

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-evidence-'));
  t.after(() => { t.mock.restoreAll(); fs.rmSync(root, { recursive: true, force: true }); });
  const directory = path.join(root, 'private');
  const proposals = [
    { action: 'update', path: 'private.txt', content: 'after', expectedContentSha256: hash('before') },
    { action: 'create', path: 'added.txt', content: 'new' }
  ];
  const userId = 'owner-a';
  const tenantId = 'tenant-a';
  const executionId = 'exec-1';
  const step = 1;
  const planRevision = 2;
  const tool = 'project.execute_change';
  const input = { proposals, checks: [] };
  const operationId = jsonHash({ tenantId, executionId, planRevision, step, tool, input });
  const workspaceRoot = '/private/workspace';
  const binding = { tenantId, operationId, workspaceId: hash(workspaceRoot), changeSetHash: jsonHash(proposals) };
  const context = {
    session: { authorized: true, userId, tenantId },
    execution: { userId, tenantId, executionId, planRevision },
    plan: { executionId, planRevision, step, tool, workspaceRoot, input },
    attempt: { executionId, planRevision, step, tool, operationId, resolvedInput: structuredClone(input) }
  };
  const reservation = { ...context.attempt, tenantId, key: operationId, stamp };
  delete reservation.resolvedInput;
  const store = new Store({ directory });
  const changes = [
    { action: 'update', path: 'private.txt', beforeExists: true, beforeType: 'regular',
      beforeMode: 0o644, beforeContent: 'before', beforeContentSha256: hash('before'), afterContentSha256: hash('after') },
    { action: 'create', path: 'added.txt', beforeExists: false, beforeType: 'absent',
      beforeMode: null, beforeContent: null, beforeContentSha256: null, afterContentSha256: hash('new') }
  ];
  const intent = store.beginIntent({ ...binding, changes }).intent;
  const receipt = store.write({ ...binding, requireIntentJournal: true,
    result: { status: 'verified', verification: { status: 'passed', failed: 0 }, changeSet: { changes: structuredClone(proposals) } } });
  const receiptFile = store.receiptPath(operationId, tenantId);
  const intentFile = store.intentPath(operationId, tenantId);
  const ports = { directory, readContext: async () => context,
    readDurableReservation: async () => reservation };
  const reader = require('../../../../src/infrastructure/execution/project-evidence-reader');
  return { root, directory, receiptFile, intentFile, receipt, intent, ports, context, reservation,
    read: (options = {}) => reader({ ...ports, ...options }) };
}

function spyWrites(t) {
  const calls = [];
  for (const key of ['mkdirSync', 'renameSync', 'unlinkSync', 'writeFileSync', 'writeSync',
    'chmodSync', 'fchmodSync', 'truncateSync', 'appendFileSync', 'rmSync', 'mkdtempSync']) {
    t.mock.method(fs, key, () => { calls.push(key); throw Error('write'); });
  }
  for (const [type, key] of [[Store, 'read'], [Store, 'readIntent'], [Store, 'beginIntent'],
    [Store, 'write'], [Lock, 'acquire']]) {
    t.mock.method(type.prototype, key, () => { calls.push(key); throw Error('side effect'); });
  }
  const open = fs.openSync;
  t.mock.method(fs, 'openSync', (file, flags, ...args) => {
    const { O_WRONLY, O_RDWR, O_CREAT, O_TRUNC, O_APPEND } = fs.constants;
    if (typeof flags !== 'number' || flags & (O_WRONLY | O_RDWR | O_CREAT | O_TRUNC | O_APPEND)) {
      calls.push('open'); throw Error('write flags');
    }
    return open(file, flags, ...args);
  });
  return calls;
}

function snapshot(dir) {
  return fs.readdirSync(dir).sort().map(file => {
    const name = path.join(dir, file);
    const fd = fs.openSync(name, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const { uid, mode, ino, ctimeNs } = fs.fstatSync(fd, { bigint: true });
      return [file, uid, mode, ino, ctimeNs, hash(fs.readFileSync(fd))];
    } finally {
      fs.closeSync(fd);
    }
  });
}

test('reader exposes only a frozen report from real store documents, without touching storage', linux, async t => {
  const f = fixture(t);
  const before = snapshot(f.directory);
  const keys = [];
  const calls = spyWrites(t);
  const result = await f.read({ readDurableReservation: async key => {
    keys.push(key); return f.reservation;
  } });
  assert.deepEqual(result, report());
  assert.ok([result, result.intent, result.receipt, ...keys].every(Object.isFrozen));
  const key = { tenantId: f.reservation.tenantId, operationId: f.reservation.key };
  assert.deepEqual(keys, [key, key]);
  const opens = fs.openSync.mock.calls.filter(c => String(c.arguments[0]).endsWith('.json'));
  assert.equal(opens.length, 2);
  for (const call of opens) assert.ok(call.arguments[1] & fs.constants.O_NOFOLLOW);
  assert.deepEqual(calls, []);
  t.mock.restoreAll();
  assert.deepEqual(snapshot(f.directory), before);
});

test('owner, scope, attempt, plan and reservation must all match before any file opens', async t => {
  const f = fixture(t);
  const calls = spyWrites(t);
  for (const [section, field, value] of [
    ['session', 'authorized', false], ['session', 'userId', 'owner-b'], ['execution', 'tenantId', 'other'],
    ['execution', 'executionId', 'other'], ['attempt', 'operationId', hash('other')], ['attempt', 'step', 0],
    ['plan', 'planRevision', 1], ['plan', 'tool', 'other'], ['plan', 'input', {}],
    ['plan', 'workspaceRoot', null], ['attempt', 'resolvedInput', {}], ['session', 'tenantId', '']
  ]) {
    const copy = structuredClone(f.context);
    copy[section][field] = value;
    assert.deepEqual(await f.read({ readContext: async () => copy }), denied, field);
  }
  for (const field of Object.keys(f.reservation)) {
    const copy = { ...f.reservation };
    delete copy[field];
    assert.deepEqual(await f.read({ readDurableReservation: () => copy }), denied, field);
    if (field !== 'stamp') {
      copy[field] = 'other';
      assert.deepEqual(await f.read({ readDurableReservation: () => copy }), denied, field);
    }
  }
  assert.deepEqual(await f.read({ readDurableReservation: () => null }), denied);
  for (const name of ['readContext', 'readDurableReservation']) {
    assert.deepEqual(await f.read({ [name]: undefined }), noIdentity);
    assert.deepEqual(await f.read({ [name]: async () => { throw Error('private'); } }), noIdentity);
  }
  assert.equal(fs.openSync.mock.callCount(), 0);
  assert.deepEqual(calls, []);
});

test('revocation, a changed reservation or an unavailable recheck discard the entire result', linux, async t => {
  const f = fixture(t);
  let n = 0;
  assert.deepEqual(await f.read({ readContext: () => ++n === 1 ? f.context : null }), denied);
  n = 0;
  assert.deepEqual(await f.read({ readDurableReservation: () =>
    ++n === 1 ? f.reservation : { ...f.reservation, stamp: stamp.slice(0, -1) + '2' } }), denied);
  n = 0;
  assert.deepEqual(await f.read({ readContext: () => {
    if (++n === 2) throw Error('private');
    return f.context;
  } }), noIdentity);
});

test('missing or foreign document identity stops both slots even with invalid evidence fields', linux, async t => {
  const f = fixture(t);
  for (const kind of ['receipt', 'intent']) {
    for (const field of ['tenantId', 'operationId', 'workspaceId', 'changeSetHash']) {
      for (const value of [undefined, hash('foreign')]) {
        save(f[kind + 'File'], { ...f[kind], [field]: value, recordedAt: 'invalid' });
        assert.deepEqual(await f.read(), denied, kind + field);
      }
    }
    save(f[kind + 'File'], f[kind]);
  }
  for (const workspaceRoot of ['/other', '/another']) {
    const plan = { ...f.context.plan, workspaceRoot };
    assert.deepEqual(await f.read({ readContext: () => ({ ...f.context, plan }) }), denied);
  }
});

test('legacy evidence remains descriptive and is never upgraded', linux, async t => {
  const f = fixture(t);
  const v2 = { ...f.intent, version: 2, changes: f.intent.changes.map(({ beforeMode, beforeType, ...c }) => c) };
  save(f.intentFile, v2);
  const old = { ...pending, legacy: true, version: 2, metadata: 'not_recorded' };
  assert.deepEqual(await f.read(), report(present, old));
  save(f.receiptFile, { ...f.receipt, outcome: undefined });
  const legacy = { ...present, legacy: true, record: 'legacy' };
  assert.deepEqual(await f.read(), report(legacy, old, 'not_comparable'));
  save(f.intentFile, { ...f.intent, version: 1, changes: undefined });
  const before = snapshot(f.directory);
  assert.deepEqual(await f.read(), report(legacy,
    { ...old, version: 1, count: 0 }, 'not_comparable'));
  assert.deepEqual(snapshot(f.directory), before);
});

test('missing receipt, missing intent, both absent and absent storage are distinct', linux, async t => {
  const f = fixture(t);
  fs.unlinkSync(f.intentFile);
  assert.deepEqual(await f.read(), report(present, absent, 'not_comparable'));
  fs.unlinkSync(f.receiptFile);
  assert.deepEqual(await f.read(), report(absent, absent, 'not_comparable'));
  save(f.intentFile, f.intent);
  assert.deepEqual(await f.read(), report(absent, pending, 'not_comparable'));
  const missing = path.join(f.root, 'missing');
  assert.deepEqual(await f.read({ directory: missing }), unavailable);
  assert.equal(fs.existsSync(missing), false);
});

test('compare journal order, content and full rollback records without deciding an outcome', linux, async t => {
  const f = fixture(t);
  const r = f.receipt;
  r.result.changeSet.changes.reverse();
  save(f.receiptFile, r);
  assert.deepEqual(await f.read(), report(present, pending, 'mismatched'));
  r.result.changeSet.changes.reverse();
  r.outcome = 'rolled_back';
  r.result.status = 'failed';
  r.result.rollback = { rolledBack: true, restored: f.intent.changes.map(c =>
    ({ path: c.path, existed: c.beforeExists, contentSha256: c.beforeContentSha256 })) };
  const rolled = { ...present, record: 'rolled_back' };
  save(f.receiptFile, r);
  assert.deepEqual(await f.read(), report(rolled));
  r.result.rollback.restored[0].contentSha256 = hash('different');
  save(f.receiptFile, r);
  assert.deepEqual(await f.read(), report(rolled, pending, 'mismatched'));
  r.result.rollback.restored.length = 0;
  save(f.receiptFile, r);
  assert.deepEqual(await f.read(), report(rejected('schema'), pending, 'not_comparable'));
});

test('strict decoding, duplicate keys including escaped names, version, schema and integrity', linux, async t => {
  const f = fixture(t);
  const json = JSON.stringify(f.intent);
  for (const [raw, reason] of [
    [json.slice(0, -1), 'schema'], [Buffer.from([0xc0, 0xaf]), 'encoding'],
    [json.replace('"version":3', '"version":1,"v\\u0065rsion":3'), 'schema'],
    [json.replace('"beforeExists":true', '"beforeExists":false,"beforeExists":true'), 'schema'],
    [JSON.stringify({ ...f.intent, version: 99 }), 'unsupported_version'],
    [JSON.stringify({ ...f.intent, recordedAt: 'yesterday' }), 'schema'],
    [json.replace('before"', 'edited"'), 'integrity'],
    [json.replace('"beforeMode":420', '"beforeMode":512'), 'schema']
  ]) {
    fs.writeFileSync(f.intentFile, raw);
    assert.deepEqual(await f.read(), report(present, rejected(reason), 'not_comparable'), reason);
  }
  fs.writeFileSync(f.intentFile, json);
  save(f.receiptFile, { ...f.receipt, outcome: null });
  assert.deepEqual(await f.read(), report(rejected('schema'), pending, 'not_comparable'));
});

test('exact document byte caps and one byte over, independently', linux, async t => {
  const f = fixture(t);
  for (const [kind, cap] of [['receipt', 1048576], ['intent', 2097152]]) {
    const file = f[kind + 'File'];
    const body = JSON.stringify(f[kind]);
    fs.writeFileSync(file, body.padEnd(cap));
    assert.deepEqual(await f.read(), report());
    fs.appendFileSync(file, ' ');
    const invalid = rejected('size');
    assert.deepEqual(await f.read(), kind === 'receipt'
      ? report(invalid, pending, 'not_comparable') : report(present, invalid, 'not_comparable'));
    save(file, f[kind]);
  }
});

test('journal item count, per-file bytes and aggregate bytes are bounded', linux, async t => {
  const f = fixture(t);
  for (const [count, bytes, accepted] of [
    [10, 1, true], [11, 1, false], [1, 262144, true], [1, 262145, false],
    [4, 262144, true], [5, 209716, false]
  ]) {
    const body = 'x'.repeat(bytes);
    const changes = Array.from({ length: count }, (_, i) => ({ ...f.intent.changes[0],
      path: 'file-' + i, beforeContent: body, beforeContentSha256: hash(body) }));
    save(f.intentFile, { ...f.intent, changes });
    assert.deepEqual((await f.read()).intent, accepted ? { ...pending, count } : rejected('size'));
  }
});

test('reject wrong permissions without repairing, creating, or locking anything', linux, async t => {
  const f = fixture(t);
  for (const mode of [0o400, 0o644, 0o1600]) {
    fs.chmodSync(f.receiptFile, mode);
    fs.chmodSync(f.intentFile, mode);
    const before = snapshot(f.directory);
    const calls = spyWrites(t);
    const result = await f.read();
    assert.deepEqual(calls, []);
    t.mock.restoreAll();
    assert.deepEqual(snapshot(f.directory), before);
    assert.deepEqual(result, report(rejected('file_policy'), rejected('file_policy'), 'not_comparable'));
  }
});

test('links, non-regular files, wrong owner and untrusted directory are refused', linux, async t => {
  const f = fixture(t);
  const other = path.join(f.root, 'other');
  fs.renameSync(f.receiptFile, other);
  const expected = report(rejected('file_policy'), pending, 'not_comparable');
  fs.symlinkSync(other, f.receiptFile);
  assert.deepEqual(await f.read(), expected);
  fs.unlinkSync(f.receiptFile);
  fs.linkSync(other, f.receiptFile);
  assert.deepEqual(await f.read(), expected);
  fs.unlinkSync(f.receiptFile);
  fs.mkdirSync(f.receiptFile);
  assert.deepEqual(await f.read(), expected);
  fs.rmdirSync(f.receiptFile);
  fs.renameSync(other, f.receiptFile);
  const lstat = fs.lstatSync;
  const fstat = fs.fstatSync;
  const foreign = stat => stat?.isFile() ? Object.assign(stat, { uid: stat.uid + 1n }) : stat;
  t.mock.method(fs, 'lstatSync', (...args) => foreign(lstat(...args)));
  t.mock.method(fs, 'fstatSync', (...args) => foreign(fstat(...args)));
  assert.deepEqual(await f.read(), report(rejected('file_policy'), rejected('file_policy'), 'not_comparable'));
  t.mock.restoreAll();
  fs.symlinkSync(f.root, other);
  assert.deepEqual(await f.read({ directory: path.join(other, 'private') }), unavailable);
  fs.chmodSync(f.directory, 0o755);
  assert.deepEqual(await f.read(), unavailable);
  assert.equal(fs.statSync(f.directory).mode & 0o777, 0o755);
});

for (const change of ['grow', 'shrink', 'replace', 'move directory', 'appear', 'same size']) {
  test('discard both slots on change during review: ' + change, linux, async t => {
    const f = fixture(t);
    if (change === 'appear') fs.unlinkSync(f.receiptFile);
    const read = fs.readSync;
    let fired = false;
    t.mock.method(fs, 'readSync', (...args) => {
      const n = read(...args);
      if (!fired) {
        fired = true;
        if (change === 'grow') fs.appendFileSync(f.receiptFile, ' ');
        if (change === 'shrink') fs.truncateSync(f.receiptFile, 5);
        if (change === 'replace') {
          fs.renameSync(f.receiptFile, path.join(f.root, 'old'));
          save(f.receiptFile, f.receipt);
        }
        if (change === 'move directory') fs.renameSync(f.directory, path.join(f.root, 'old'));
        if (change === 'appear') save(f.receiptFile, f.receipt);
        if (change === 'same size') fs.utimesSync(f.receiptFile, 1, 1);
      }
      return n;
    });
    assert.deepEqual(await f.read(), unavailable);
    assert.equal(fired, true);
  });
}

test('a file replaced during the final authorization check invalidates the report', linux, async t => {
  const f = fixture(t);
  let n = 0;
  assert.deepEqual(await f.read({ readContext: async () => {
    if (++n === 2) fs.unlinkSync(f.intentFile);
    return f.context;
  } }), unavailable);
});

for (const [method, code] of [['openSync', 'EMFILE'], ['readSync', 'EIO'],
  ['readSync', 'EACCES'], ['readSync', 'ENOENT'], ['closeSync', 'EIO']]) {
  test(method + ' ' + code + ' does not leak descriptors, evidence or system errors', linux, async t => {
    const f = fixture(t);
    const count = () => fs.readdirSync('/proc/self/fd').length;
    const baseline = count();
    const original = fs[method];
    t.mock.method(fs, method, (...args) => {
      if (method === 'closeSync') original(...args);
      throw Object.assign(new Error(f.receiptFile), { code });
    });
    assert.deepEqual(await f.read(), unavailable);
    t.mock.restoreAll();
    assert.equal(count(), baseline);
  });
}

test('conflicting explicit owner or scope fields cannot override the trusted binding', async t => {
  const f = fixture(t);
  const calls = spyWrites(t);
  for (const target of ['plan', 'attempt', 'reservation']) {
    for (const field of ['userId', 'tenantId', 'workspaceId', 'changeSetHash']) {
      const copy = structuredClone(f.context);
      const row = { ...f.reservation };
      const object = target === 'reservation' ? row : copy[target];
      object[field] = hash('unrelated');
      assert.deepEqual(await f.read({ readContext: () => copy, readDurableReservation: () => row }),
        denied, target + '.' + field);
    }
  }
  assert.equal(fs.openSync.mock.callCount(), 0);
  assert.deepEqual(calls, []);
});

test('a conflicting extra document binding stops the report even on a structurally valid receipt', linux, async t => {
  const f = fixture(t);
  for (const key of ['executionId', 'planRevision', 'tool', 'step', 'userId']) {
    save(f.receiptFile, { ...f.receipt, [key]: 'foreign' });
    assert.deepEqual(await f.read(), denied, key);
  }
});

test('a reader error after the first document produces no partial data or repair', linux, async t => {
  const f = fixture(t);
  const calls = spyWrites(t);
  const read = fs.readSync;
  let documents = 0;
  t.mock.method(fs, 'readSync', (...args) => {
    if (args[2] === 0 && ++documents === 2) throw Error('private');
    return read(...args);
  });
  assert.deepEqual(await f.read(), unavailable);
  assert.equal(documents, 2);
  assert.deepEqual(calls, []);
});

test('malformed receipt fields, partial rollback and contradictory content never compare as valid', linux, async t => {
  const f = fixture(t);
  const changes = f.receipt.result.changeSet.changes;
  const afterContentSha256 = hash('after');
  changes[0] = { ...changes[0], afterContentSha256, content: 42 };
  save(f.receiptFile, f.receipt);
  assert.deepEqual((await f.read()).receipt, rejected('schema'));
  changes[0].content = 'wrong';
  save(f.receiptFile, f.receipt);
  assert.deepEqual((await f.read()).receipt, rejected('integrity'));
  delete changes[0].content;
  save(f.receiptFile, f.receipt);
  assert.deepEqual(await f.read(), report());
  f.receipt.outcome = 'rolled_back';
  f.receipt.result.status = 'failed';
  f.receipt.result.rollback = { rolledBack: true,
    restored: [{ path: 'private.txt', existed: true, contentSha256: hash('before') }] };
  save(f.receiptFile, f.receipt);
  assert.deepEqual((await f.read()).relation, 'mismatched');
});

test('session owner changed between the two lookups rejects even a newly valid context', linux, async t => {
  const f = fixture(t);
  let n = 0;
  assert.deepEqual(await f.read({ readContext: () => {
    if (++n === 2) {
      f.context.session.userId = 'new-owner';
      f.context.execution.userId = 'new-owner';
    }
    return f.context;
  } }), denied);
});

test('a created file records absence and never fabricates observed metadata', linux, async t => {
  const f = fixture(t);
  f.intent.changes.shift();
  save(f.intentFile, f.intent);
  assert.deepEqual(await f.read(), report(present, { ...pending, count: 1, metadata: 'absent' }, 'mismatched'));
  f.intent.changes[0].beforeMode = 0o600;
  save(f.intentFile, f.intent);
  assert.deepEqual((await f.read()).intent, rejected('schema'));
});

test('unknown storage root or platform guarantees cannot be replaced by a default path', async t => {
  const f = fixture(t);
  assert.deepEqual(await f.read({ directory: 'relative' }), unavailable);
  assert.deepEqual(await f.read({ directory: undefined }), unavailable);
  assert.deepEqual(await f.read({ directory: '/' }), unavailable);
});

test('snapshot uses one descriptor per file and closes it on read error', linux, t => {
  const { directory } = fixture(t);
  const stat = t.mock.method(fs, 'fstatSync');
  const read = t.mock.method(fs, 'readFileSync');
  const close = t.mock.method(fs, 'closeSync');
  assert.equal(snapshot(directory).length, 2);
  const descriptors = mock => mock.mock.calls.map(call => call.arguments[0]);
  const opened = descriptors(stat);
  assert.equal(opened.length, 2);
  assert.deepEqual(descriptors(read), opened);
  assert.deepEqual(descriptors(close), opened);

  const error = new Error('snapshot read failed');
  read.mock.mockImplementationOnce(() => { throw error; });
  assert.throws(() => snapshot(directory), error);
  assert.equal(close.mock.callCount(), 3);
  assert.deepEqual(descriptors(close), descriptors(stat));
  t.mock.restoreAll();
});

test('a repeated nonempty but malformed stamp cannot authorize an evidence report', linux, async t => {
  const f = fixture(t);
  const prefix = stamp.slice(0, -1);
  const calls = spyWrites(t);
  for (const invalid of [
    'x', stamp.toUpperCase(), stamp + '\n', ' ' + stamp, stamp.replace('r1:', 'r2:'),
    stamp.replace('-4bd4', '-1bd4'), stamp.replace('-a94e', '-d94e'),
    ...['0', '01', '-1', '+1', '1.0', '1e2', '9007199254740992'].map(n => prefix + n)
  ]) {
    const row = { ...f.reservation, stamp: invalid };
    assert.deepEqual(await f.read({ readDurableReservation: () => row }), denied, invalid);
  }
  assert.equal(fs.openSync.mock.callCount(), 0);
  assert.deepEqual(calls, []);
  f.reservation.stamp = prefix + Number.MAX_SAFE_INTEGER;
  assert.deepEqual(await f.read(), report());
});
