'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { PostgresDatabase, BASE_SCHEMA, MIGRATIONS } = require('../../../src/infrastructure/persistence/postgres/postgres-database');
const { MIGRATION_ROLE_QUERY } = require('../../../src/infrastructure/persistence/postgres/assert-migration-database-role');
const { migratePostgres, checkPostgresSchema } = require('../../../scripts/migrate-postgres');
const connectionString = 'postgresql://orient_migrator@127.0.0.1/orient_test';
const env = { ORIENT_MIGRATION_DATABASE_URL: connectionString };
const latestVersion = MIGRATIONS.at(-1).version;
const expectedReadTables = ['schema_migrations', 'executions', 'events', 'idempotency', 'checkpoints',
  'execution_resume_leases', 'workflows', 'workflow_leases', 'workflow_dispatch_claims', 'approvals',
  'worker_nodes', 'tenant_quota_limits', 'tenant_quota_reservations', 'owner_chat_messages', 'owner_work_profiles'];
const expectedGrant = 'GRANT SELECT ON TABLE ' + expectedReadTables.map(name => 'public.' + name).join(', ') + ' TO orient_runtime';

const migrator = {
  session_user: 'orient_migrator', current_user: 'orient_migrator', can_login: true,
  has_owner_membership: true, can_set_owner_role: true,
  is_superuser: false, bypasses_rls: false, can_create_database: false, can_create_roles: false,
  can_replicate: false, inherits_roles: false, has_runtime_membership: false,
  can_create_public_schema_objects: false, owns_application_relations: false
};

function fixture({ version = 0, failSql = null, role = migrator, versions = null, readTables = expectedReadTables } = {}) {
  const calls = [];
  const client = {
    async query(sql, parameters) {
      calls.push([sql, parameters]);
      if (sql === failSql) throw new Error('migration DDL failed');
      if (sql === MIGRATION_ROLE_QUERY) return { rows: [role] };
      if (sql.includes('to_regclass')) return { rows: [{ ledger: versions === null ? null : 'schema_migrations' }] };
      if (sql.startsWith('SELECT version FROM public.schema_migrations')) return { rows: versions.map(version => ({ version })) };
      if (sql.includes('MAX(version)')) return { rows: [{ version }] };
      if (sql.includes('pg_catalog.pg_class') && sql.includes('relname = ANY')) {
        assert.deepEqual(parameters, [expectedReadTables]);
        return { rows: readTables.map(relname => ({ relname, relkind: 'r', owner: 'orient_owner' })) };
      }
      return { rows: [] };
    },
    release() { calls.push(['RELEASE']); }
  };
  return { calls, pool: {
    async connect() { return client; },
    async query() { assert.fail('migration role check must use the transaction client'); },
    async end() { calls.push(['END']); }
  } };
}

test('explicit migration requires its own URL and never uses the runtime URL', async () => {
  await assert.rejects(migratePostgres({
    env: { ORIENT_MIGRATION_DATABASE_URL: '  ', ORIENT_DATABASE_URL: connectionString, DATABASE_URL: connectionString },
    createPool() { assert.fail('must not connect with the runtime URL'); }
  }), { code: 'PERSISTENCE_MIGRATION_DATABASE_URL_REQUIRED' });
});

test('explicit migration uses the canonical schema and one transaction client', async () => {
  const { calls, pool } = fixture();
  await migratePostgres({ env, createPool(options) {
    assert.equal(options.connectionString, connectionString);
    assert.equal(options.max, 1);
    return pool;
  } });
  assert.deepEqual(calls.slice(0, 6).map(([sql]) => sql), [
    'BEGIN', MIGRATION_ROLE_QUERY, 'SET LOCAL ROLE orient_owner', 'SET LOCAL search_path TO public',
    'SELECT pg_advisory_xact_lock($1)', BASE_SCHEMA
  ]);
  assert.deepEqual(calls.filter(([sql]) => MIGRATIONS.some(migration => migration.sql === sql)).map(([sql]) => sql),
    MIGRATIONS.map(migration => migration.sql));
  assert.deepEqual(calls.find(([sql]) => sql.startsWith('INSERT INTO schema_migrations'))[1], MIGRATIONS.map(migration => migration.version));
  assert.deepEqual(calls.slice(-3).map(([sql]) => sql), ['COMMIT', 'RELEASE', 'END']);
});

test('explicit migration applies only pending versions on an existing installation', async () => {
  const { calls, pool } = fixture({ version: latestVersion - 1 });
  await migratePostgres({ env, createPool: () => pool });
  assert.deepEqual(calls.filter(([sql]) => MIGRATIONS.some(migration => migration.sql === sql)).map(([sql]) => sql),
    [BASE_SCHEMA, MIGRATIONS.at(-1).sql]);
  assert.deepEqual(calls.find(([sql]) => sql.startsWith('INSERT INTO schema_migrations'))[1], [latestVersion]);
});

test('low-level test initializer retains its existing compatibility path without runtime grants', async () => {
  const { calls, pool } = fixture({ version: latestVersion });
  await new PostgresDatabase({ pool }).initialize();
  assert.deepEqual(calls.slice(0, 3).map(([sql]) => sql), ['BEGIN', 'SELECT pg_advisory_xact_lock($1)', BASE_SCHEMA]);
  assert.equal(calls.some(([sql]) => sql.startsWith('INSERT INTO schema_migrations')), false);
  assert.deepEqual(calls.slice(-2).map(([sql]) => sql), ['COMMIT', 'RELEASE']);
});

test('explicit migration refuses a connection without the provisioned role', async () => {
  const { calls, pool } = fixture({ role: { ...migrator, session_user: 'orient_runtime_login', current_user: 'orient_runtime_login' } });
  await assert.rejects(migratePostgres({ env, createPool: () => pool }), { code: 'PERSISTENCE_MIGRATION_ROLE_INVALID' });
  assert.deepEqual(calls.map(([sql]) => sql), ['BEGIN', MIGRATION_ROLE_QUERY, 'ROLLBACK', 'RELEASE', 'END']);
});

test('explicit migration rolls back and closes the separate pool on DDL failure', async () => {
  const { calls, pool } = fixture({ failSql: MIGRATIONS[1].sql });
  await assert.rejects(migratePostgres({ env, createPool: () => pool }), /migration DDL failed/);
  assert.deepEqual(calls.slice(-3).map(([sql]) => sql), ['ROLLBACK', 'RELEASE', 'END']);
  assert.equal(calls.some(([sql]) => sql === 'COMMIT'), false);
});

test('schema check is read-only and shares the migration coordination lock', async () => {
  const versions = MIGRATIONS.map(migration => migration.version);
  const { calls, pool } = fixture({ versions });
  assert.deepEqual(await checkPostgresSchema({ env, createPool: () => pool }), { currentVersion: latestVersion });
  assert.deepEqual(calls.map(([sql]) => sql), [
    'BEGIN READ ONLY', MIGRATION_ROLE_QUERY, 'SET LOCAL ROLE orient_owner', 'SET LOCAL search_path TO public',
    "SET LOCAL lock_timeout = '5s'", 'SELECT pg_advisory_xact_lock_shared($1)',
    "SELECT to_regclass('public.schema_migrations') AS ledger", 'SELECT version FROM public.schema_migrations ORDER BY version',
    'COMMIT', 'RELEASE', 'END'
  ]);
});

test('schema check reports missing, behind, ahead, and inconsistent histories without changing them', async () => {
  const versions = MIGRATIONS.map(migration => migration.version);
  for (const [label, pending, code] of [
    ['missing', null, 'PERSISTENCE_SCHEMA_NOT_INITIALIZED'],
    ['empty', [], 'PERSISTENCE_SCHEMA_NOT_INITIALIZED'],
    ['behind', versions.slice(0, -1), 'PERSISTENCE_SCHEMA_BEHIND'],
    ['ahead', [...versions, latestVersion + 1], 'PERSISTENCE_SCHEMA_AHEAD'],
    ['hole', versions.filter((_, index) => index !== 1), 'PERSISTENCE_SCHEMA_HISTORY_INVALID']
  ]) {
    const { calls, pool } = fixture({ versions: pending });
    await assert.rejects(checkPostgresSchema({ env, createPool: () => pool }), { code }, label);
    assert.deepEqual(calls.slice(-3).map(([sql]) => sql), ['ROLLBACK', 'RELEASE', 'END']);
    assert.equal(calls.some(([sql]) => sql === BASE_SCHEMA || sql.startsWith('INSERT INTO')), false);
  }
});

test('explicit migration grants exactly the exported runtime read allowlist before commit', async () => {
  const { calls, pool } = fixture({ version: latestVersion });
  await migratePostgres({ env, createPool: () => pool });
  const sql = calls.map(([statement]) => statement);
  assert.equal(sql.filter(statement => statement.startsWith('GRANT ')).length, 1);
  assert.equal(sql.at(-4), expectedGrant);
  assert.equal(sql.some(statement => /ALTER DEFAULT PRIVILEGES|REVOKE/.test(statement)), false);
  assert.deepEqual(sql.slice(-3), ['COMMIT', 'RELEASE', 'END']);
  const exported = require('../../../src/infrastructure/persistence/postgres/postgres-runtime-read-grants').RUNTIME_READ_TABLES;
  assert.deepEqual(exported, expectedReadTables);
  assert.equal(Object.isFrozen(exported), true);
});

test('explicit migration fails loudly and rolls back when an allowlisted table is missing', async () => {
  const { calls, pool } = fixture({ version: latestVersion, readTables: expectedReadTables.filter(name => name !== 'owner_work_profiles') });
  await assert.rejects(migratePostgres({ env, createPool: () => pool }), error =>
    error.code === 'PERSISTENCE_RUNTIME_READ_TABLE_MISSING' && error.message.includes('owner_work_profiles'));
  assert.deepEqual(calls.slice(-3).map(([sql]) => sql), ['ROLLBACK', 'RELEASE', 'END']);
  assert.equal(calls.some(([sql]) => sql.startsWith('GRANT ')), false);
});

test('explicit migration rolls back if the runtime SELECT grant fails', async () => {
  const { calls, pool } = fixture({ version: latestVersion, failSql: expectedGrant });
  await assert.rejects(migratePostgres({ env, createPool: () => pool }), /migration DDL failed/);
  assert.deepEqual(calls.slice(-3).map(([sql]) => sql), ['ROLLBACK', 'RELEASE', 'END']);
});
