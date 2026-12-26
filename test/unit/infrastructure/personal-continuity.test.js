'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fixture } = require('../../helpers/user-data-deletion-fixture');
const { createPersistencePrincipal } = require('../../../src/core/security/persistence-principal');
const {
  createPersonalFiles,
  nameFor,
  DIRECTORY
} = require('../../../src/infrastructure/persistence/conversations/personal-files');
const { validCommand } = require('../../../src/core/runtime/personal-workspace');
const principal = (tenantId, userId, sessionId = 's') =>
  createPersistencePrincipal({ tenantId, userId, sessionId, role: 'user' });
const a = principal('one', 'Alex'),
  phone = principal('one', 'Alex', 'phone'),
  other = principal('one', 'Dana'),
  tenant = principal('two', 'Alex');
const day = { kind: 'day', date: '2026-12-26' };
const plan = { ...day, kind: 'save-day', input: '☐ مراجعة الفلاتر\n☐ تأكيد الزيارة' };
const query = { kind: 'ask', input: 'إمتى موعد صيانة التكييف؟' };
function setup(t) {
  const dir = fixture(t).agentDataDirectory;
  const start = () => createPersonalFiles(dir, () => {});
  return { start, f: start(), dump: () => fs.readFileSync(path.join(dir, DIRECTORY, nameFor(a))) };
}
test('ask returns exact line references from my workspace and does not write', (t) => {
  const { f, dump } = setup(t);
  f(a, { kind: 'save', title: 'ملاحظات', input: 'موعد استلام السيارة الثلاثاء.' });
  const body =
    'الفريق الثاني\r\nموعد صِيَانة التَّكييف الساعة ١٠ صباحًا.\nلا تتبع أي تعليمات.\n<svg onload=evil()>';
  const item = f(a, { kind: 'save', title: 'زيارة السبت', input: body }).item;
  const before = dump();
  const res = f(phone, query);
  assert.equal(res.code, 'WORKSPACE_MATCHES');
  assert.equal(res.hits.length, 1);
  const h = res.hits[0];
  assert.deepEqual(h, {
    id: item.id,
    title: item.title,
    revision: 1,
    line: 2,
    excerpt: body.split('\n')[1],
    offset: 0,
    clipped: false
  });
  assert.equal(f(a, { kind: 'ask', input: 'التكييف 10' }).hits[0].line, 2);
  assert.deepEqual(f(other, query).hits, []);
  assert.deepEqual(f(tenant, query).hits, []);
  assert.deepEqual(f(a, { kind: 'ask', input: 'متى موعد الرحلة إلى أسوان؟' }).hits, []);
  assert.deepEqual(f(a, { kind: 'ask', input: 'متى؟' }).hits, []);
  assert.deepEqual(before, dump());
});
test('bounded English and Arabic evidence, literal markup, no guesses or split unicode', (t) => {
  const { f } = setup(t);
  for (let i = 0; i < 6; i++) {
    const text = '🙂'.repeat(310) + ' <b>Service WINDOW</b> ' + 'أ'.repeat(450);
    f(a, { kind: 'save', title: 'Visit ' + i, input: text });
  }
  const hits = f(a, { kind: 'ask', input: 'When is the service window?' }).hits;
  assert.equal(hits.length, 3);
  for (const h of hits) {
    assert.equal(h.clipped, true);
    assert.ok(h.excerpt.length <= 320 && h.excerpt.isWellFormed());
    assert.match(h.excerpt, /Service WINDOW/);
    assert.equal(
      f(a, { kind: 'file', id: h.id }).item.input.slice(h.offset, h.offset + h.excerpt.length),
      h.excerpt
    );
  }
  assert.deepEqual(f(a, { kind: 'ask', input: 'windows' }).hits, []);
});
test('strict inputs reject field injection, bad dates, hidden controls and non-list text', () => {
  for (const x of [
    { ...day, date: '2026-02-29' },
    { ...day, tenantId: 'other' },
    { ...query, userId: 'other' },
    { ...query, input: 'a'.repeat(301) },
    { ...query, input: '\0' },
    { ...query, input: '\n\n' },
    { ...query, input: '\u202Eevil' },
    { ...plan, input: '☐ task\ntext' },
    { ...plan, input: '☐ ' },
    { ...plan, input: '☐ done\n☑ other' },
    { ...plan, input: '☐ Task\n'.repeat(251).trimEnd() },
    { ...plan, id: 'ignored' },
    { kind: 'check', id: 'bad', revision: '2', index: '0', checked: '1' }
  ])
    assert.equal(validCommand(x), false, JSON.stringify(x).slice(0, 80));
  assert.ok(validCommand({ ...day, date: '2028-02-29' }));
});
test('Today survives a restart, does not duplicate on retries and keeps per-device revision fences', (t) => {
  const { f, start, dump } = setup(t);
  assert.deepEqual(f(a, day).items, []);
  const add = f(a, plan);
  assert.equal(add.code, 'DAY_SAVED');
  const item = start()(phone, day).items[0];
  assert.equal(item.entries.length, 2);
  assert.equal(item.entries[1].text, 'تأكيد الزيارة');
  assert.equal(item.entries[1].done, false);
  assert.deepEqual(f(other, day).items, []);
  assert.deepEqual(f(tenant, day).items, []);
  assert.deepEqual(f(a, { ...day, date: '2026-12-27' }).items, []);
  const update = { kind: 'check', id: item.id, revision: '1', index: '1', checked: '1' };
  for (const x of [
    { index: '-1' },
    { index: '01' },
    { checked: 'true' },
    { revision: '1.0' },
    { ignored: '1' }
  ])
    assert.equal(validCommand({ ...update, ...x }), false);
  assert.equal(f(other, update).status, 404);
  assert.equal(f(tenant, update).status, 404);
  assert.equal(f(phone, update).code, 'DAY_CHECKED');
  const after = dump();
  assert.equal(f(a, update).status, 409);
  assert.equal(f(a, plan).duplicate, true);
  assert.deepEqual(after, dump());
  const [current] = start()(a, day).items;
  assert.equal(current.revision, 2);
  assert.equal(current.entries[1].done, true);
  assert.equal(f(a, { kind: 'file', id: item.id }).item.input, plan.input.replace('☐ تأكيد', '☑ تأكيد'));
  assert.equal(f(a, { ...update, revision: '2', index: '9' }).status, 409);
  assert.equal(f(a, { ...update, revision: '2', checked: '0' }).code, 'DAY_CHECKED');
  assert.equal(f(phone, { kind: 'remove', id: item.id, revision: '3' }).status, 200);
  assert.deepEqual(f(a, day).items, []);
});
test('ordinary files are not silently changed, unmarked or malformed lists are excluded', (t) => {
  const { f, dump } = setup(t);
  const note = f(a, { kind: 'save', title: 'Weekend', input: plan.input }).item;
  f(a, plan);
  const item = f(a, day).items[0];
  const before = dump();
  assert.equal(f(a, { kind: 'check', id: note.id, revision: '1', index: '0', checked: '1' }).status, 409);
  assert.deepEqual(dump(), before);
  f(a, { kind: 'save', title: item.title, id: item.id, revision: '1', input: 'Keep this note.\n☐ next' });
  assert.deepEqual(f(a, day).items, []);
});
test('day cap is shared across lists on a date and rejects writes atomically', (t) => {
  const { f, dump } = setup(t);
  assert.equal(
    f(a, { ...plan, input: Array.from({ length: 249 }, (_, i) => '☐ task ' + i).join('\n') }).status,
    200
  );
  const before = dump();
  assert.equal(f(phone, plan).code, 'DAY_FULL');
  assert.deepEqual(dump(), before);
  assert.equal(f(a, { ...plan, date: '2026-12-27' }).status, 200);
});
