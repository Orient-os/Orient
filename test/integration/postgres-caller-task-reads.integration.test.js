'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Pool } = require('pg');
const { PostgresPersistence } = require('../../src/infrastructure/persistence/postgres/postgres-persistence');
const {
  createPersistencePrincipal, assertRecordBelongsToPrincipal
} = require('../../src/core/security/persistence-principal');

test('PostgreSQL caller task reads run with a limited login and the identity guard reports conflicting records', { timeout: 20000 }, async () => {
  assert.ok(process.env.DATABASE_URL, 'DATABASE_URL is required for the PostgreSQL limited-login proof');
  const suffix = randomUUID().replaceAll('-', '');
  const schema = 'task_reads_' + suffix;
  const role = 'task_reader_' + suffix;
  const password = randomUUID();
  const admin = new Pool({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 5000 });
  const connection = new URL(process.env.DATABASE_URL);
  connection.username = role;
  connection.password = password;
  const runtime = new Pool({
    connectionString: connection.toString(), options: '-c search_path=' + schema,
    connectionTimeoutMillis: 5000, statement_timeout: 5000
  });
  try {
    await admin.query('CREATE SCHEMA ' + schema);
    await admin.query(`CREATE ROLE ${role} LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD '${password}'`);
    await admin.query(`
      CREATE TABLE ${schema}.executions (
        execution_id text PRIMARY KEY, tenant_id text NOT NULL, payload jsonb NOT NULL, updated_at timestamptz NOT NULL
      );
      CREATE TABLE ${schema}.events (
        event_id text PRIMARY KEY, tenant_id text NOT NULL, execution_id text NOT NULL,
        payload jsonb NOT NULL, timestamp timestamptz NOT NULL
      );
      GRANT USAGE ON SCHEMA ${schema} TO ${role};
      GRANT SELECT ON ${schema}.executions, ${schema}.events TO ${role};
    `);
    const principal = createPersistencePrincipal({
      tenantId: 'tenant', userId: 'private-reader', role: 'user', sessionId: 'read-session'
    });
    const other = 'private-other-user';
    const valid = { executionId: randomUUID(), tenantId: principal.tenantId, userId: principal.userId };
    const foreign = { executionId: randomUUID(), tenantId: principal.tenantId, userId: other };
    const conflict = { ...valid, executionId: randomUUID(), metadata: { userId: other }, input: 'private-content' };
    for (const record of [valid, foreign, conflict]) {
      await admin.query(`INSERT INTO ${schema}.executions VALUES($1,$2,$3,NOW())`,
        [record.executionId, record.tenantId, record]);
      await admin.query(`INSERT INTO ${schema}.events VALUES($1,$2,$3,$4,NOW())`,
        [randomUUID(), record.tenantId, record.executionId, { executionId: record.executionId, userId: record.userId }]);
    }

    const identity = await runtime.query(`
      SELECT session_user, current_user, rolsuper, rolbypassrls, rolcreaterole,
        has_table_privilege(current_user, 'executions', 'INSERT') AS can_insert,
        has_schema_privilege(current_user, current_schema(), 'CREATE') AS can_create
      FROM pg_roles WHERE rolname = current_user
    `);
    assert.deepEqual(identity.rows, [{
      session_user: role, current_user: role, rolsuper: false, rolbypassrls: false,
      rolcreaterole: false, can_insert: false, can_create: false
    }]);
    const { executions, events } = new PostgresPersistence({ pool: runtime });
    const options = { tenantId: principal.tenantId, persistencePrincipal: principal };
    assert.deepEqual(await executions.findById(valid.executionId, options), valid);
    assert.equal(await executions.findById(foreign.executionId, options), null);
    assert.deepEqual(await events.findByExecutionId(valid.executionId, options), [{ executionId: valid.executionId, userId: principal.userId }]);
    assert.deepEqual(await events.findByExecutionId(foreign.executionId, options), []);
    const page = await executions.findPage(options);
    assert.equal(page.executions.some(record => record.executionId === foreign.executionId), false);
    assert.equal(await executions.findById(conflict.executionId, options), null);
    assert.deepEqual(await events.findByExecutionId(conflict.executionId, options), []);
    assert.equal(page.total, 1);
    assert.deepEqual(page.executions, [valid]);

    // Preserve the standalone diagnostic contract as well as the direct SQL assertions.
    const diagnostics = [];
    const safe = [valid, conflict].filter(record => assertRecordBelongsToPrincipal(record, principal, {
      recordType: 'execution', skipConflictingIdentity: true,
      onIdentityConflict: diagnostic => diagnostics.push(diagnostic)
    }));
    assert.deepEqual(safe, [valid]);
    assert.deepEqual(diagnostics, [{
      recordType: 'execution', recordId: conflict.executionId, code: 'PERSISTENCE_IDENTITY_CONFLICT'
    }]);
    assert.doesNotMatch(JSON.stringify(diagnostics), /private-/);
  } finally {
    try {
      await runtime.end();
    } finally {
      try {
        await admin.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE');
        await admin.query('DROP ROLE IF EXISTS ' + role);
      } finally {
        await admin.end();
      }
    }
  }
});
