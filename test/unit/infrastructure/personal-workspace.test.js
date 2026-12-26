'use strict';
const test = require('node:test'),
  assert = require('node:assert/strict'),
  fs = require('node:fs'),
  path = require('node:path');
const { fixture, password } = require('../../helpers/user-data-deletion-fixture');
const {
  DIRECTORY,
  nameFor,
  createPersonalFiles
} = require('../../../src/infrastructure/persistence/conversations/personal-files');
const { createPersistencePrincipal } = require('../../../src/core/security/persistence-principal');
const { deleteUserData } = require('../../../src/infrastructure/data-maintenance/user-data-deletion');
const { prepare } = require('../../../src/core/runtime/personal-draft');
const p = (tenantId, role = 'user', userId = 'user') =>
  createPersistencePrincipal({ tenantId, role, userId, sessionId: 's' });
const save = { kind: 'save', title: 'Notes', input: 'Test note' };
test('scoped files cannot be opened by another tenant, owner, or a forged principal. Survive reopen', (t) => {
  const site = fixture(t);
  const dir = site.agentDataDirectory;
  const open = () => createPersonalFiles(dir, () => {});
  const f = open(),
    a = p('ta'),
    b = p('tb');
  assert.throws(() => f(p('ta', 'owner'), save));
  assert.throws(() => f({ ...a }, save));
  assert.ok(!fs.existsSync(path.join(dir, DIRECTORY)));
  const { item } = f(a, save);
  const command = { kind: 'file', id: item.id };
  assert.deepEqual(open()(a, command).item, item);
  assert.equal(f(b, command).status, 404);
  assert.equal(f(p('ta', 'user', 'bob'), command).status, 404);
  const dirpath = path.join(dir, DIRECTORY);
  const original = path.join(dirpath, nameFor(a));
  assert.equal(fs.statSync(original).mode & 0o777, 0o600);
  if (process.platform === 'linux') {
    const other = path.join(dirpath, nameFor(b));
    fs.copyFileSync(original, other);
    assert.throws(() => f(b, command));
    fs.unlinkSync(other);
    fs.symlinkSync(original, other);
    assert.throws(() => f(b, command));
    fs.unlinkSync(other);
    fs.linkSync(original, other);
    assert.throws(() => f(b, command));
    assert.throws(() => f(a, command));
  }
});
test('approved tenant deletion removes that workspace and preserves the other tenant', async (t) => {
  const site = fixture(t);
  const f = createPersonalFiles(site.agentDataDirectory, () => {});
  const a = p('tenant-a'),
    b = p('tenant-b');
  f(a, save);
  const kept = f(b, save).item;
  await deleteUserData({
    ...site,
    scope: { kind: 'tenant', tenantId: 'tenant-a' },
    password,
    confirmation: 'DELETE:tenant-a'
  });
  assert.deepEqual(f(a, { kind: 'files' }).items, []);
  assert.deepEqual(f(b, { kind: 'file', id: kept.id }).item, kept);
});
test('workspace bounds and stale writes never discard current work', (t) => {
  const site = fixture(t);
  const f = createPersonalFiles(site.agentDataDirectory, () => {}),
    a = p('t');
  for (let i = 0; i < 80; i++) assert.equal(f(a, save).status, 200);
  assert.equal(f(a, save).code, 'WORKSPACE_FULL');
  const first = f(a, { kind: 'files' }).items[0];
  assert.equal(f(a, { ...save, id: first.id, revision: '1', input: 'Next' }).status, 200);
  assert.equal(f(a, { kind: 'remove', id: first.id, revision: '1' }).status, 409);
  assert.equal(f(a, { kind: 'file', id: first.id }).item.input, 'Next');
});
test('selects important sentences from across a document without making new claims', () => {
  const input =
    'افتتاحية قصيرة. المقدمة هنا. ستبدأ صيانة المحرك غدًا. تستغرق صيانة المحرك ساعة. يجب فصل المحرك قبل الصيانة.';
  const output = prepare({ kind: 'summary', input, lang: 'ar' });
  assert.match(output, /صيانة المحرك/);
  assert.match(output, /يجب فصل المحرك/);
  for (const line of output.split('\n').slice(1)) assert.ok(input.includes(line));
});
test('calendar folds Arabic lines and escapes injected calendar properties', () => {
  const text = prepare({
    kind: 'calendar',
    input: 'جلسة'.repeat(35) + '\nATTENDEE:bad',
    start: '2027-01-01T11:30:00.000Z'
  });
  for (const line of text.split('\r\n')) assert.ok(Buffer.byteLength(line) <= 75);
  assert.doesNotMatch(text, /\r\nATTENDEE:/);
  assert.match(text.replaceAll('\r\n ', ''), /\\nATTENDEE:/);
});
