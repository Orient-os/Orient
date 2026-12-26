'use strict';

const assert = require('node:assert/strict');
const { Pool } = require('pg');
const { PostgresPersistence } = require('../../src/infrastructure/persistence/postgres/postgres-persistence');
const { createPersistencePrincipal } = require('../../src/core/security/persistence-principal');
const { measureCallerReads } = require('./postgres-read-load');

// The caller contract is exercised using the real, provisioned runtime login.
// Only the independent administrator inserts synthetic legacy/corrupt fixtures.
async function proveCallerReadContract(t, admin, runtimeUrl) {
  const tenantId = 'caller-fixture';
  const A = 'caller-a';
  const B = 'caller-b';
  const principal = (userId, role = 'user') => createPersistencePrincipal({
    tenantId, userId, role, sessionId: 'session-' + userId
  });
  const scope = (userId, role) => ({ persistencePrincipal: principal(userId, role) });
  const runtime = new Pool({ connectionString: runtimeUrl, max: 1, statement_timeout: 5000 });
  const executions = [
    ['a-both', tenantId, { userId: A, metadata: { userId: A, tenantId } }],
    ['a-top', tenantId, { userId: A }],
    ['a-meta', tenantId, { metadata: { userId: A, tenantId } }],
    ['a-legacy-empty', tenantId, { userId: '', metadata: { userId: A } }],
    ['a-conflict', tenantId, { userId: A, metadata: { userId: B } }],
    ['a-tenant-conflict', tenantId, { userId: A, metadata: { tenantId: 'foreign' } }],
    ['a-top-tenant-conflict', tenantId, { userId: A, tenantId: 'foreign' }],
    ['a-malformed', tenantId, { userId: A, metadata: { userId: 42 } }],
    ['a-malformed-container', tenantId, { userId: A, metadata: 'not-an-object' }],
    ['a-foreign-tenant', 'foreign', { userId: A }],
    ['b-top', tenantId, { userId: B }],
    ['missing', tenantId, {}],
    ['numeric', tenantId, { userId: 123 }],
    ['owner', tenantId, { userId: 'owner', metadata: { userId: 'legacy-owner-metadata' } }]
  ];
  const events = [
    ['valid-top', 'a-both', tenantId, { userId: A }],
    ['valid-data', 'a-both', tenantId, { data: { userId: A, tenantId } }],
    ['valid-meta', 'a-both', tenantId, { data: { metadata: { userId: A } } }],
    ['foreign-user', 'a-both', tenantId, { data: { userId: B } }],
    ['conflicting-user', 'a-both', tenantId, { userId: A, data: { userId: B } }],
    ['conflicting-meta', 'a-both', tenantId, { data: { userId: A, metadata: { userId: B } } }],
    ['malformed-user', 'a-both', tenantId, { userId: A, data: { userId: 42 } }],
    ['missing-user', 'a-both', tenantId, {}],
    ['foreign-payload-tenant', 'a-both', tenantId, { data: { userId: A, tenantId: 'foreign' } }],
    ['foreign-row-tenant', 'a-both', 'foreign', { userId: A }],
    ['foreign-execution', 'b-top', tenantId, { userId: A }],
    ['conflicting-execution', 'a-conflict', tenantId, { userId: A }],
    ['foreign-execution-tenant', 'a-foreign-tenant', tenantId, { userId: A }],
    ['orphan', 'missing-execution', tenantId, { userId: A }],
    ['owner-legacy-event', 'owner', tenantId, {}]
  ];
  const ids = records => records.map(x => x.executionId);
  const eventIds = records => records.map(x => x.id);
  const expected = ['a-legacy-empty', 'a-meta', 'a-top', 'a-both'];
  try {
    for (const [index, [id, tenant, payload]] of executions.entries()) {
      await admin.query('INSERT INTO public.executions(execution_id,tenant_id,payload,updated_at) VALUES($1,$2,$3,$4)',
        [id, tenant, { executionId: id, ...payload }, new Date(Date.UTC(2026, 0, 1, 0, index))]);
    }
    for (const [index, [id, executionId, tenant, payload]] of events.entries()) {
      await admin.query('INSERT INTO public.events(event_id,tenant_id,execution_id,type,timestamp,payload) VALUES($1,$2,$3,$4,$5,$6)',
        [id, tenant, executionId, 'execution.completed', new Date(Date.UTC(2026, 0, 1, 0, index)), { id, executionId, ...payload }]);
    }
    const before = (await admin.query('SELECT execution_id,payload FROM public.executions ORDER BY execution_id')).rows;
    const eventsBefore = (await admin.query('SELECT event_id,payload FROM public.events ORDER BY event_id')).rows;
    const roles = (await runtime.query(`SELECT session_user,current_user,rolsuper,rolbypassrls,
      has_schema_privilege(current_user,'public','CREATE') AS ddl,
      has_table_privilege(current_user,'public.executions','INSERT') AS dml
      FROM pg_roles WHERE rolname=current_user`)).rows;
    assert.deepEqual(roles, [{ session_user: 'orient_runtime_login', current_user: 'orient_runtime_login',
      rolsuper: false, rolbypassrls: false, ddl: false, dml: false }]);
    const { executions: repo, events: stream } = new PostgresPersistence({ pool: runtime });
    await t.test('detail accepts matching legacy identities and rejects conflicts, foreign rows and missing identities', async () => {
      assert.equal((await repo.findById('a-both', scope(A))).executionId, 'a-both');
      for (const id of ['a-conflict', 'a-tenant-conflict', 'a-top-tenant-conflict', 'a-malformed', 'a-malformed-container', 'a-foreign-tenant', 'b-top', 'missing', 'nonexistent']) {
        assert.equal(await repo.findById(id, scope(A)), null, id);
      }
      for (const id of ['a-top','a-meta','a-legacy-empty']) assert.equal((await repo.findById(id, scope(A)))?.executionId, id);
      assert.equal(await repo.findById('numeric', scope('123')), null);
      await assert.rejects(repo.findById('a-top', { tenantId: 'foreign', ...scope(A) }), { code: 'TENANT_PERSISTENCE_MISMATCH' });
    });
    await t.test('list, count and offset pagination share the same scope before LIMIT', async () => {
      assert.deepEqual(ids(await repo.findAll(scope(A))), expected);
      const first = await repo.findPage({ ...scope(A), limit: 2, offset: 0 });
      const second = await repo.findPage({ ...scope(A), limit: 2, offset: 2 });
      const empty = await repo.findPage({ ...scope(A), limit: 2, offset: 4 });
      assert.deepEqual([first.total, second.total, empty.total], [4, 4, 4]);
      assert.deepEqual([...ids(first.executions), ...ids(second.executions), ...ids(empty.executions)], expected);
    });
    await t.test('event scope binds execution and explicit event identity before LIMIT', async () => {
      assert.deepEqual(eventIds(await stream.findByExecutionId('a-both', scope(A))), ['valid-top', 'valid-data', 'valid-meta']);
      assert.deepEqual(eventIds(await stream.findByExecutionId('a-both', { ...scope(A), limit: 2 })), ['valid-data', 'valid-meta']);
      for (const id of ['a-conflict', 'b-top', 'a-foreign-tenant', 'missing-execution']) {
        assert.deepEqual(await stream.findByExecutionId(id, scope(A)), [], id);
      }
    });
    await t.test('single-connection pool alternates distinct users without leaking the principal', async () => {
      for (const user of [A, B, A, B]) {
        const page = await repo.findPage(scope(user));
        assert.deepEqual(ids(page.executions), user === A ? expected : ['b-top']);
        assert.equal(await repo.findById(user === A ? 'b-top' : 'a-top', scope(user)), null);
        const session = (await runtime.query("SELECT nullif(current_setting('app.orient_owner_id', true),'') AS user_id")).rows[0];
        assert.equal(session.user_id, null);
      }
    });
    await t.test('owner and unscoped internal reads retain their previous contract', async () => {
      const owner = scope('owner','owner');
      assert.deepEqual(ids(await repo.findAll(owner)), ['owner']);
      assert.equal((await repo.findById('owner', owner)).metadata.userId, 'legacy-owner-metadata');
      assert.equal((await repo.findPage(owner)).total, 1);
      assert.deepEqual(eventIds(await stream.findByExecutionId('owner', owner)), ['owner-legacy-event']);
      assert.equal((await repo.findAll({ tenantId })).length, executions.filter(row => row[1] === tenantId).length);
      assert.deepEqual((await admin.query('SELECT execution_id,payload FROM public.executions ORDER BY execution_id')).rows, before);
      assert.deepEqual((await admin.query('SELECT event_id,payload FROM public.events ORDER BY event_id')).rows, eventsBefore);
    });
    const load = await measureCallerReads(admin, runtimeUrl, [
      { tenantId, userId: A, expected },
      { tenantId: 'foreign', userId: A, expected: ['a-foreign-tenant'] },
      { tenantId, userId: B, expected: ['b-top'] },
      { tenantId: 'foreign', userId: B, expected: [] }
    ]);
    assert.deepEqual((await admin.query('SELECT execution_id,payload FROM public.executions ORDER BY execution_id')).rows, before);
    assert.deepEqual((await admin.query('SELECT event_id,payload FROM public.events ORDER BY event_id')).rows, eventsBefore);
    return load;
  } finally {
    await runtime.end();
    await admin.query('DELETE FROM public.events WHERE event_id=ANY($1::text[])', [events.map(row => row[0])]);
    await admin.query('DELETE FROM public.executions WHERE execution_id=ANY($1::text[])', [executions.map(row => row[0])]);
  }
}

module.exports = { proveCallerReadContract };
