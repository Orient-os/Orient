'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const Ledger = require('../../src/infrastructure/security/action-audit-ledger');

const identities = [
  { name: 'workspace.read', version: '1' },
  { name: 'workspace.read', version: '2' }
];
const base = { type: 'action.started', actionId: null, approvalId: null, tool: 'workspace.read', step: 1 };
const versioned = (version, matching = true) => ({
  ...base, type: 'action.succeeded', formatVersion: 1, specName: 'workspace.read',
  specVersion: version, specMatched: matching
});
function rows(data) {
  let previousHash = null;
  return data.map((metadata, i) => {
    const payload = { sequence: i + 1, timestamp: '2026-12-31T20:00:00.000Z', previousHash, ...metadata };
    previousHash = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
    return { ...payload, hash: previousHash };
  });
}
const encode = records => records.map(x => JSON.stringify(x) + '\n').join('');
async function fixture(t, input = [base, versioned('1'), versioned('2'), base], rotation = 'none') {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orient-audit-history-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'actions.jsonl');
  const records = rows(input);
  await fs.writeFile(file + '.segment-1', encode(records.slice(0, 1)), { mode: 0o600 });
  await fs.writeFile(file + '.part-1', encode(records.slice(1, 2)), { mode: 0o600 });
  const pending = rotation === 'none' ? null : { sequence: records.length, hash: records.at(-1).hash };
  const active = rotation === 'sealed' ? file + '.part-2' : file;
  await fs.writeFile(active, encode(records.slice(2)), { mode: 0o600 });
  await fs.writeFile(file + '.segments', JSON.stringify({ version: 1, legacyEnds: [1], parts: 1, pending }) + '\n', { mode: 0o600 });
  return { file, dir, records };
}
async function snapshot(dir) {
  return Promise.all((await fs.readdir(dir)).sort().map(async name => [name, (await fs.readFile(path.join(dir, name))).toString('hex')]));
}
function reader(file, historicalContracts = identities) {
  return new Ledger(file, { historicalContracts });
}
async function readComplete(f, audit) {
  const before = await snapshot(f.dir);
  assert.deepEqual(await audit.verify(), { ok: true, records: f.records.length });
  assert.deepEqual(await audit.listRecent(), [...f.records].reverse());
  assert.equal(await audit.export(), encode(f.records));
  assert.deepEqual(await audit.checkpoint(), { version: 1, sequence: f.records.length, hash: f.records.at(-1).hash });
  assert.deepEqual(await audit.verify({ version: 1, sequence: 1, hash: f.records[0].hash }), { ok: true, records: f.records.length });
  assert.deepEqual(await snapshot(f.dir), before);
}

test('R06 mixed legacy and historical versions verify, reopen and export byte-exact across archive boundaries', async t => {
  const f = await fixture(t);
  await readComplete(f, reader(f.file));
  await readComplete(f, reader(f.file));
});
for (const rotation of ['reserved', 'sealed']) {
  test('R06 interrupted rotation (' + rotation + ') preserves index v1 and complete original export', async t => {
    const f = await fixture(t, undefined, rotation);
    await readComplete(f, reader(f.file));
  });
}
test('R06 missing historical identity fails explicitly at its row without dropping previous or following rows', async t => {
  const f = await fixture(t);
  const audit = reader(f.file, [{ name: 'workspace.read', version: '2' }]);
  const before = await snapshot(f.dir);
  assert.deepEqual(await audit.verify(), {
    ok: false, sequence: 2, reason: 'HISTORICAL_READER_MISSING', specName: 'workspace.read', specVersion: '1'
  });
  for (const read of [() => audit.export(), () => audit.listRecent(), () => audit.checkpoint()]) {
    await assert.rejects(read, { code: 'ACTION_AUDIT_INTEGRITY_FAILED' });
  }
  assert.deepEqual(await snapshot(f.dir), before);
});
test('R06 versioned reader is read-only even on a completely legacy ledger', async t => {
  const f = await fixture(t, [base, base, base]);
  const audit = reader(f.file);
  const before = await snapshot(f.dir);
  await assert.rejects(() => audit.record(base), { code: 'ACTION_AUDIT_READ_ONLY' });
  assert.deepEqual(await snapshot(f.dir), before);
  await readComplete(f, audit);
});
test('R06 historical identity snapshot is independent of later catalog mutation', async t => {
  const f = await fixture(t);
  const contracts = identities.map(x => ({ ...x }));
  const audit = reader(f.file, contracts);
  contracts[0].version = '3';
  contracts.length = 0;
  await readComplete(f, audit);
});
test('R06 rejects an unknown format, partial metadata, an extra content field and false success even when correctly hashed', async t => {
  const cases = [
    [{ ...versioned('1'), formatVersion: 2 }, 'ROW_FORMAT_UNSUPPORTED'],
    [Object.fromEntries(Object.entries(versioned('1')).filter(([key]) => key !== 'specVersion')), 'INVALID_RECORD'],
    [{ ...versioned('1'), content: 'private evidence' }, 'INVALID_RECORD'],
    [versioned('1', false), 'INVALID_RECORD'],
    [{ ...versioned('1'), specName: 'other.read' }, 'INVALID_RECORD']
  ];
  for (const [bad, reason] of cases) {
    const f = await fixture(t, [base, bad, versioned('2')]);
    const audit = reader(f.file);
    const before = await snapshot(f.dir);
    assert.deepEqual(await audit.verify(), { ok: false, sequence: 2, reason });
    await assert.rejects(() => audit.export(), { code: 'ACTION_AUDIT_INTEGRITY_FAILED' });
    assert.deepEqual(await snapshot(f.dir), before);
  }
});
test('R06 missing or unsupported segment index refuses partial export without modifying evidence', async t => {
  for (const mode of ['missing', 'unsupported']) {
    const f = await fixture(t);
    if (mode === 'missing') await fs.unlink(f.file + '.segments');
    else await fs.writeFile(f.file + '.segments', JSON.stringify({ version: 2, legacyEnds: [1], parts: 1, pending: null }) + '\n');
    const before = await snapshot(f.dir);
    const audit = reader(f.file);
    assert.deepEqual(await audit.verify(), { ok: false, sequence: 1, reason: mode === 'missing' ? 'SEGMENT_INDEX_MISSING' : 'SEGMENT_INDEX_INVALID' });
    await assert.rejects(() => audit.export(), { code: 'ACTION_AUDIT_INTEGRITY_FAILED' });
    assert.deepEqual(await snapshot(f.dir), before);
  }
});
test('R06 cross-segment previousHash mismatch and tampered historical digest fail at exact row', async t => {
  for (const field of ['previousHash', 'hash']) {
    const f = await fixture(t);
    const record = { ...f.records[1], [field]: 'a'.repeat(64) };
    await fs.writeFile(f.file + '.part-1', encode([record]));
    const before = await snapshot(f.dir);
    const audit = reader(f.file);
    assert.deepEqual(await audit.verify(), { ok: false, sequence: 2, reason: field === 'hash' ? 'HASH_MISMATCH' : 'PREVIOUS_HASH_MISMATCH' });
    await assert.rejects(() => audit.export(), { code: 'ACTION_AUDIT_INTEGRITY_FAILED' });
    assert.deepEqual(await snapshot(f.dir), before);
  }
});
test('R06 existing writer cannot open a mixed chain without explicit historical reader', async t => {
  const f = await fixture(t);
  const before = await snapshot(f.dir);
  const current = new Ledger(f.file);
  await assert.rejects(() => current.record(base), { code: 'ACTION_AUDIT_INTEGRITY_FAILED' });
  assert.deepEqual(await current.verify(), { ok: false, sequence: 2, reason: 'INVALID_RECORD' });
  assert.deepEqual(await snapshot(f.dir), before);
});

test('R06 missing optional match stays absent; false match stays false for failure', async t => {
  const { specMatched, ...withoutMatch } = versioned('1');
  const f = await fixture(t, [base, withoutMatch, { ...versioned('2', false), type: 'action.failed' }]);
  await readComplete(f, reader(f.file));
  const result = await reader(f.file).listRecent();
  assert.equal(Object.hasOwn(result[1], 'specMatched'), false);
  assert.equal(result[0].specMatched, false);
});
test('R06 historical rows cannot disguise duplicate fields or reorder canonical keys', async t => {
  for (const mutate of [
    row => row.replace('"specVersion":"1"', '"specVersion":"1","specVersion":"1"'),
    row => row.replace('"formatVersion":1,"specName":"workspace.read"', '"specName":"workspace.read","formatVersion":1')
  ]) {
    const f = await fixture(t);
    await fs.writeFile(f.file + '.part-1', mutate(encode([f.records[1]])));
    const before = await snapshot(f.dir);
    assert.deepEqual(await reader(f.file).verify(), { ok: false, sequence: 2, reason: 'INVALID_RECORD' });
    await assert.rejects(() => reader(f.file).export(), { code: 'ACTION_AUDIT_INTEGRITY_FAILED' });
    assert.deepEqual(await snapshot(f.dir), before);
  }
});
test('R06 invalid or duplicate historical identities are rejected before any filesystem access', async t => {
  const f = await fixture(t);
  const before = await snapshot(f.dir);
  for (const invalid of [
    null, [{ name: 'workspace.read', version: '01' }],
    [{ name: 'workspace.read', version: '1', execute() { throw new Error('must never execute'); } }],
    [identities[0], identities[0]]
  ]) {
    assert.throws(() => reader(f.file, invalid), { code: 'ACTION_AUDIT_HISTORY_INVALID' });
  }
  assert.deepEqual(await snapshot(f.dir), before);
});
