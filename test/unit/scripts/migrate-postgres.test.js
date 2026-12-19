'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { PostgresDatabase, BASE_SCHEMA, MIGRATIONS } = require('../../../src/infrastructure/persistence/postgres/postgres-database');
const { MIGRATION_ROLE_QUERY } = require('../../../src/infrastructure/persistence/postgres/assert-migration-database-role');
const { migratePostgres } = require('../../../scripts/migrate-postgres');
const connectionString = 'postgresql://orient_migrator@127.0.0.1/orient_test';
const env = { ORIENT_MIGRATION_DATABASE_URL: connectionString };
const latestVersion = MIGRATIONS.at(-1).version;
const migrator = {
  session_user: 'orient_migrator', current_user: 'orient_migrator', can_login: true,
  has_owner_membership: true, can_set_owner_role: true,
  is_superuser: false, bypasses_rls: false, can_create_database: false, can_create_roles: false,
  can_replicate: false, inherits_roles: false, has_runtime_membership: false,
  can_create_public_schema_objects: false, owns_application_relations: false
};

function fixture({ version = 0, failSql = null, role = migrator } = {}) {
  const calls = [];
  const client = {
    async query(sql, parameters) {
      calls.push([sql, parameters]);
      if (sql === failSql) throw new Error('migration DDL failed');
      if (sql === MIGRATION_ROLE_QUERY) return { rows: [role] };
      if (sql.includes('MAX(version)')) return { rows: [{ version }] };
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

test('ordinary startup retains its existing compatibility path', async () => {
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
