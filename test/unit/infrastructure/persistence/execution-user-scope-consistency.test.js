'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const createPersistence = require('../../../../src/infrastructure/persistence/persistence-factory');
const { createPersistencePrincipal } = require('../../../../src/core/security/persistence-principal');

const principal = createPersistencePrincipal({ tenantId: 'local', userId: 'caller-a', role: 'user', sessionId: 'scope-fixture' });
const options = { tenantId: 'local', persistencePrincipal: principal };
const timestamp = '2026-01-01T00:00:00.000Z';

// Seed the storage representation directly: normal writes must not create
// inconsistent legacy records. The reads use the real repository and principal.
function fixture(t, persistenceMode) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-execution-scope-'));
  const persistence = createPersistence({ persistenceMode, agentDataDirectory: root });
  t.after(async () => {
    await persistence.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const records = [
    { executionId: 'own', tenantId: 'local', userId: 'caller-a', metadata: { tenantId: 'local', userId: 'caller-a' } },
    { executionId: 'own-empty', tenantId: 'local', userId: 'caller-a', metadata: { tenantId: 'local', userId: 'caller-a' } },
    { executionId: 'foreign-tenant', tenantId: 'other', userId: 'caller-a', metadata: { tenantId: 'other', userId: 'caller-a' } },
    { executionId: 'foreign-user', tenantId: 'local', userId: 'caller-b', metadata: { tenantId: 'local', userId: 'caller-b' } },
    { executionId: 'conflict', tenantId: 'local', userId: 'caller-a', metadata: { tenantId: 'local', userId: 'caller-b' } },
    { executionId: 'unowned', tenantId: 'local', metadata: { tenantId: 'local' } }
  ].map(record => ({ ...record, status: 'completed', updatedAt: timestamp }));
  const events = [...records.map(record => record.executionId).filter(id => id !== 'own-empty'), 'orphan'].map(executionId => ({
    id: 'evt-' + executionId, executionId, type: 'execution.completed', timestamp,
    data: { tenantId: 'local', userId: 'caller-a' }
  }));
  events.push({ id: 'foreign-event', executionId: 'own', type: 'execution.completed', timestamp,
    data: { tenantId: 'local', userId: 'caller-b' } });
  events.push({ id: 'foreign-tenant-event', executionId: 'own', type: 'execution.completed', timestamp,
    data: { tenantId: 'other', userId: 'caller-a' } });
  const { db, executions, events: eventRepository } = persistence.adapter;
  if (persistenceMode === 'json') {
    fs.writeFileSync(path.join(root, 'executions.json'), JSON.stringify(records), { mode: 0o600 });
    fs.writeFileSync(path.join(root, 'events.json'), JSON.stringify(events), { mode: 0o600 });
  } else {
    for (const record of records) db.run('INSERT INTO executions(execution_id,payload,updated_at) VALUES(?,?,?)',
      [record.executionId, JSON.stringify(record), record.updatedAt]);
    for (const event of events) db.run('INSERT INTO events(event_id,tenant_id,execution_id,type,timestamp,payload) VALUES(?,?,?,?,?,?)',
      [event.id, event.data.tenantId, event.executionId, event.type, event.timestamp, JSON.stringify(event)]);
  }
  return { root, executions, events: eventRepository, db };
}

for (const mode of ['sqlite', 'json']) {
  test(mode + ' returns only the authorized event for an owned execution', t => {
    const { executions, events } = fixture(t, mode);
    assert.equal(executions.findById('own', options).executionId, 'own');
    assert.deepEqual(events.findByExecutionId('own', options).map(event => event.id), ['evt-own']);
    assert.deepEqual(events.findByExecutionId('own-empty', options), []);
  });
  test(mode + ' derives event tenant from principal when tenant option is omitted', t => {
    const { events } = fixture(t, mode);
    assert.deepEqual(events.findByExecutionId('own', { persistencePrincipal: principal }).map(event => event.id), ['evt-own']);
  });
  for (const id of ['foreign-tenant', 'foreign-user', 'conflict', 'unowned', 'orphan']) {
    test(mode + ' event repository rejects ' + id + ' execution even for caller-owned event', t => {
      const { executions, events } = fixture(t, mode);
      assert.equal(executions.findById(id, options), null);
      assert.throws(() => events.findByExecutionId(id, options), { code: 'EXECUTION_NOT_FOUND' });
    });
  }
}

test('SQLite user pagination counts and pages only the authorized records', t => {
  const { db, executions } = fixture(t, 'sqlite');
  for (const [id, userId, updatedAt] of [
    ['own-newer', 'caller-a', '2026-01-01T00:02:00.000Z'],
    ['own-newest', 'caller-a', '2026-01-01T00:03:00.000Z'],
    ['foreign-newest', 'caller-b', '2026-01-01T00:04:00.000Z']
  ]) {
    const record = { executionId: id, tenantId: 'local', userId, metadata: { tenantId: 'local', userId }, status: 'completed', updatedAt };
    db.run('INSERT INTO executions(execution_id,payload,updated_at) VALUES(?,?,?)', [id, JSON.stringify(record), updatedAt]);
  }
  const page = executions.findPage({ ...options, limit: 2, offset: 1 });
  assert.equal(page.total, 4);
  assert.equal(page.limit, 2);
  assert.equal(page.offset, 1);
  assert.deepEqual(page.executions.map(record => record.executionId), ['own-newer', 'own-empty']);
});

for (const state of ['missing', 'corrupt']) {
  test('JSON direct event lookup fails closed with ' + state + ' execution storage', t => {
    const { root, events } = fixture(t, 'json');
    const file = path.join(root, 'executions.json');
    if (state === 'missing') fs.unlinkSync(file);
    else fs.writeFileSync(file, '{malformed-json');
    assert.throws(() => events.findByExecutionId('own', options), { code: 'EXECUTION_NOT_FOUND' });
  });
}

test('SQLite tenant-only internal event read keeps its existing unscoped-execution contract', t => {
  const { events } = fixture(t, 'sqlite');
  assert.deepEqual(events.findByExecutionId('orphan', { tenantId: 'local' }).map(event => event.id), ['evt-orphan']);
});

test('JSON still requires a validated principal for non-empty direct event lookups', t => {
  const { events } = fixture(t, 'json');
  assert.throws(() => events.findByExecutionId('own', { tenantId: 'local' }), { code: 'PERSISTENCE_PRINCIPAL_REQUIRED' });
});

test('standalone JSON repository cannot prove ownership without its execution repository', t => {
  const { root } = fixture(t, 'json');
  const EventRepository = require('../../../../src/infrastructure/persistence/json/event.repository');
  const standalone = new EventRepository(path.join(root, 'events.json'));
  assert.throws(() => standalone.findByExecutionId('own', options), { code: 'EXECUTION_NOT_FOUND' });
});

test('standalone SQLite repository cannot prove ownership without its execution repository', t => {
  const { db, events } = fixture(t, 'sqlite');
  const standalone = new events.constructor(db);
  assert.throws(() => standalone.findByExecutionId('own', options), { code: 'EXECUTION_NOT_FOUND' });
});

test('personal SQLite pagination uses a single ordered scan and retains only the requested page', t => {
  const { db, executions } = fixture(t, 'sqlite');
  const record = { tenantId: 'local', userId: 'caller-a', id: 'legacy', updatedAt: timestamp };
  db.run('INSERT INTO executions(execution_id,payload,updated_at) VALUES(?,?,?)',
    ['missing', JSON.stringify(record), timestamp]);
  // The original principal-scoped API still includes its legacy row.
  assert.equal(executions.findPage(options).total, 3);
  t.mock.method(executions, 'findAll', () => assert.fail('personal page materialized the full history'));
  const scan = t.mock.method(db, 'iterate');
  const request = { ...options, personalTasksOnly: true, limit: 1 };
  assert.deepEqual(executions.findPage(request).executions.map(row => row.executionId), ['own-empty']);
  assert.equal(scan.mock.callCount(), 1);
  const next = executions.findPage({ ...request, offset: 1 });
  assert.equal(scan.mock.callCount(), 2);
  assert.equal(next.total, 2);
  assert.deepEqual(next.executions.map(row => row.executionId), ['own']);
  assert.throws(() => executions.findPage({ ...request, tenantId: 'other' }), { code: 'TENANT_PERSISTENCE_MISMATCH' });
  assert.throws(() => executions.findPage({ ...request, persistencePrincipal: null }));
  assert.equal(scan.mock.callCount(), 2);
});
