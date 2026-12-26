'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { performance } = require('node:perf_hooks');
const { setTimeout: delay } = require('node:timers/promises');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { Pool } = require('pg');
const { MIGRATIONS } = require('../../src/infrastructure/persistence/postgres/postgres-database');
const { migratePostgres, checkPostgresSchema } = require('../../scripts/migrate-postgres');
const { provisionPostgresRoles } = require('../../scripts/provision-postgres-roles');

const { proveCallerReadContract } = require('../helpers/postgres-caller-read-contract');

const enabled = process.env.ORIENT_RUN_ROLE_PROVISIONING_INTEGRATION === '1';

// Use the real application entry point and a disposable owner identity. No
// administrative or migrator connection is passed to the child process.
async function exerciseRuntimeStartup(databaseUrl, { expectedFailure = false, failureMessage = /npm run db:migrate with the migrator role/ } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-runtime-schema-test-'));
  const listener = net.createServer();
  let child;
  let closed;
  try {
    listener.listen(0, '127.0.0.1');
    await once(listener, 'listening');
    const port = listener.address().port;
    await new Promise(resolve => listener.close(resolve));
    const origin = 'http://127.0.0.1:' + port;
    const bootstrap = 'fixture-bootstrap-' + randomUUID();
    const rotated = 'fixture-rotated-' + randomUUID();
    const env = {
      ...process.env, NODE_ENV: 'production', ORIENT_OWNER_BOOTSTRAP_PASSWORD: bootstrap,
      ORIENT_OWNER_EMAIL: 'pg-fixture@orient.invalid', ORIENT_DATA_DIR: path.join(root, '.orient-data'),
      ORIENT_ACTION_AUDIT_DIRECTORY: path.join(root, 'audit'), ORIENT_PERSISTENCE: 'postgres',
      ORIENT_PERSISTENCE_PROFILE: 'local', ORIENT_PERSISTENCE_CAPABILITIES: '', ORIENT_TENANT_ID: 'local',
      ORIENT_DATABASE_URL: databaseUrl, DATABASE_URL: '', ORIENT_MIGRATION_DATABASE_URL: '',
      ORIENT_ADMIN_DATABASE_URL: '', ORIENT_MODEL_PROVIDER: 'none', ORIENT_ALLOW_UNSANDBOXED: '',
      ORIENT_BROWSER_RUNTIME_ORIGIN: '', HOST: '127.0.0.1', PORT: String(port)
    };
    child = spawn(process.execPath, ['app.js'], {
      cwd: path.resolve(__dirname, '../..'), env, stdio: ['ignore', 'pipe', 'pipe']
    });
    let output = '';
    child.stdout.on('data', data => { output += data; });
    child.stderr.on('data', data => { output += data; });
    closed = once(child, 'close');
    let exited = false;
    closed.then(() => { exited = true; });
    const post = (endpoint, body, headers = {}) => fetch(origin + endpoint, {
      method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body), signal: AbortSignal.timeout(2000)
    });
    let login;
    const deadline = Date.now() + 10000;
    while (!exited && Date.now() < deadline) {
      try { login = await post('/api/owner/login', { username: 'Admin', password: bootstrap }); break; }
      catch { await delay(80); }
    }
    if (expectedFailure) {
      assert.equal(login, undefined, 'invalid ledger must not open the HTTP listener');
      assert.equal(exited, true, 'startup must exit rather than hang');
      assert.deepEqual(await closed, [1, null]);
      assert.match(output, failureMessage);
      assert.doesNotMatch(output, /ORIENT started/);
    } else {
      assert.ok(login, 'restricted runtime application must become ready');
      assert.equal(login.status, 200);
      const cookie = result => result.headers.get('set-cookie').split(';', 1)[0];
      const token = (await login.json()).csrfToken;
      const rotation = await post('/api/owner/password', { password: rotated, confirmPassword: rotated },
        { Cookie: cookie(login), 'X-ORIENT-CSRF': token });
      assert.equal(rotation.status, 200);
      // Real public login must still be refused by the production PostgreSQL gate.
      const signup = await post('/api/auth/register', { username: 'PgCallerFixture', password: 'fixture-caller-' + randomUUID() });
      assert.equal(signup.status, 201);
      const callerCookie = cookie(signup);
      assert.equal((await signup.json()).role, 'user');
      const me = await fetch(origin + '/api/auth/me', { headers: { Cookie: callerCookie }, signal: AbortSignal.timeout(3000) });
      assert.equal(me.status, 200);
      assert.equal((await me.json()).role, 'user');
      const mutation = await post('/api/v1/tasks', { goal: 'fixture must not execute' }, { Cookie: callerCookie });
      assert.equal(mutation.status, 401);
      assert.equal((await mutation.json()).code, 'OWNER_AUTH_REQUIRED');
      for (const endpoint of ['/api/v1/tasks', '/api/v1/tasks/fixture', '/api/v1/tasks/fixture/events']) {
        const denied = await fetch(origin + endpoint, { headers: { Cookie: callerCookie }, signal: AbortSignal.timeout(3000) });
        assert.equal(denied.status, 401, endpoint);
        assert.equal((await denied.json()).code, 'OWNER_AUTH_REQUIRED');
      }
      const response = await fetch(origin + '/api/v1/tasks', {
        headers: { Cookie: cookie(rotation) }, signal: AbortSignal.timeout(3000)
      });
      assert.equal(response.status, 200);
      assert.deepEqual((await response.json()).items, []);
      child.kill('SIGTERM');
      let shutdownTimer;
      try {
        const timeout = new Promise((_, reject) => {
          shutdownTimer = setTimeout(() => reject(new Error('Runtime did not stop after SIGTERM')), 5000);
        });
        assert.deepEqual(await Promise.race([closed, timeout]), [0, null]);
      } finally { clearTimeout(shutdownTimer); }
    }
  } finally {
    if (listener.listening) await new Promise(resolve => listener.close(resolve));
    if (child && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await closed;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}


test('PostgreSQL 17 provisions isolated ORIENT roles and transfers owned objects', { skip: !enabled }, async t => {
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, application_name: 'orient-role-provisioning-integration-test' });
  try {
    await pool.query('CREATE TABLE IF NOT EXISTS public.executions (execution_id TEXT PRIMARY KEY)');
    await pool.query('CREATE TABLE IF NOT EXISTS public.schema_migrations (version INTEGER PRIMARY KEY)');
    await pool.query('CREATE SEQUENCE IF NOT EXISTS public.workflow_lease_fencing_seq');

    await provisionPostgresRoles({
      pool,
      migratorPassword: 'migrator-secret-' + Date.now(),
      runtimePassword: 'runtime-secret-' + Date.now()
    });

    const roles = await pool.query(`
      SELECT rolname, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls, rolcanlogin, rolinherit
      FROM pg_roles
      WHERE rolname = ANY($1::text[])
      ORDER BY rolname
    `, [['orient_owner', 'orient_migrator', 'orient_runtime', 'orient_runtime_login']]);
    assert.equal(roles.rows.length, 4);
    const byName = Object.fromEntries(roles.rows.map(row => [row.rolname, row]));
    for (const name of ['orient_owner', 'orient_runtime', 'orient_migrator', 'orient_runtime_login']) {
      assert.equal(byName[name].rolsuper, false);
      assert.equal(byName[name].rolcreatedb, false);
      assert.equal(byName[name].rolcreaterole, false);
      assert.equal(byName[name].rolreplication, false);
      assert.equal(byName[name].rolbypassrls, false);
    }
    assert.equal(byName.orient_owner.rolcanlogin, false);
    assert.equal(byName.orient_runtime.rolcanlogin, false);
    assert.equal(byName.orient_migrator.rolcanlogin, true);
    assert.equal(byName.orient_runtime_login.rolcanlogin, true);
    assert.equal(byName.orient_runtime_login.rolinherit, true);
    assert.equal(byName.orient_migrator.rolinherit, false);

    const ownership = await pool.query(`
      SELECT c.relname, r.rolname AS owner
      FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner
      WHERE c.relnamespace = 'public'::regnamespace
        AND c.relname = ANY($1::text[])
      ORDER BY c.relname
    `, [['executions', 'schema_migrations', 'workflow_lease_fencing_seq']]);
    assert.equal(ownership.rows.length, 3);
    assert.ok(ownership.rows.every(row => row.owner === 'orient_owner'));

    const membership = await pool.query(`
      SELECT
        pg_has_role('orient_migrator', 'orient_owner', 'MEMBER') AS migrator_owner,
        pg_has_role('orient_runtime_login', 'orient_runtime', 'MEMBER') AS runtime_group,
        pg_has_role('orient_runtime_login', 'orient_owner', 'MEMBER') AS runtime_owner,
        EXISTS (
          SELECT 1 FROM pg_auth_members membership
          JOIN pg_roles granted ON granted.oid = membership.roleid
          JOIN pg_roles member ON member.oid = membership.member
          WHERE granted.rolname = 'orient_owner' AND member.rolname = session_user
        ) AS admin_owner_membership
    `);
    assert.equal(membership.rows[0].migrator_owner, true);
    assert.equal(membership.rows[0].runtime_group, true);
    assert.equal(membership.rows[0].runtime_owner, false);
    assert.equal(membership.rows[0].admin_owner_membership, true);

    const runtimePrivileges = await pool.query(`
      SELECT
        has_table_privilege('orient_runtime_login', 'public.executions', 'SELECT') AS can_read,
        has_table_privilege('orient_runtime_login', 'public.executions', 'INSERT') AS can_insert
    `);
    assert.equal(runtimePrivileges.rows[0].can_read, false);
    assert.equal(runtimePrivileges.rows[0].can_insert, false);

    await t.test('the restricted migration login initializes an empty database and re-runs without changes', async () => {
      const databaseName = 'orient_migrate_' + randomUUID().replaceAll('-', '');
      const migratorPassword = 'migrator-secret-' + randomUUID();
      const target = new URL(process.env.DATABASE_URL);
      target.pathname = '/' + databaseName;
      await pool.query('CREATE DATABASE ' + databaseName);
      const targetAdmin = new Pool({ connectionString: target.toString() });
      try {
        await provisionPostgresRoles({ pool: targetAdmin, migratorPassword, runtimePassword: 'runtime-secret-' + randomUUID() });
        const migratorUrl = new URL(target);
        migratorUrl.username = 'orient_migrator';
        migratorUrl.password = migratorPassword;
        const env = { ORIENT_MIGRATION_DATABASE_URL: migratorUrl.toString() };
        await assert.rejects(checkPostgresSchema({ env }), { code: 'PERSISTENCE_SCHEMA_NOT_INITIALIZED' });
        const ledgerBefore = await targetAdmin.query("SELECT to_regclass('public.schema_migrations') AS ledger");
        assert.equal(ledgerBefore.rows[0].ledger, null);
        await migratePostgres({ env });
        const before = await targetAdmin.query('SELECT version, applied_at FROM schema_migrations ORDER BY version');
        assert.deepEqual(before.rows.map(row => row.version), MIGRATIONS.map(migration => migration.version));
        const ownership = await targetAdmin.query(
          "SELECT tableowner FROM pg_tables WHERE schemaname = 'public' AND tablename = 'schema_migrations'"
        );
        assert.equal(ownership.rows[0].tableowner, 'orient_owner');
        await migratePostgres({ env });
        const after = await targetAdmin.query('SELECT version, applied_at FROM schema_migrations ORDER BY version');
        assert.deepEqual(after.rows, before.rows);
        const currentVersion = MIGRATIONS.at(-1).version;
        assert.deepEqual(await checkPostgresSchema({ env }), { currentVersion });
        const afterCheck = await targetAdmin.query('SELECT version, applied_at FROM schema_migrations ORDER BY version');
        assert.deepEqual(afterCheck.rows, before.rows);
        await targetAdmin.query('DELETE FROM schema_migrations WHERE version = $1', [currentVersion]);
        await assert.rejects(checkPostgresSchema({ env }), { code: 'PERSISTENCE_SCHEMA_BEHIND' });
        const stillBehind = await targetAdmin.query('SELECT MAX(version) AS version FROM schema_migrations');
        assert.equal(stillBehind.rows[0].version, currentVersion - 1);
      } finally {
        await targetAdmin.end();
        await pool.query('DROP DATABASE ' + databaseName);
      }
    });
    await t.test('restricted runtime starts only with a current ledger and cannot mutate schema or data', async t => {
      const databaseName = 'orient_startup_' + randomUUID().replaceAll('-', '');
      const target = new URL(process.env.DATABASE_URL);
      target.pathname = '/' + databaseName;
      await pool.query('CREATE DATABASE ' + databaseName);
      const admin = new Pool({ connectionString: target.toString() });
      const migratorPassword = 'migrator-fixture-' + randomUUID();
      const runtimePassword = 'runtime-fixture-' + randomUUID();
      try {
        await provisionPostgresRoles({ pool: admin, migratorPassword, runtimePassword });
        const migrator = new URL(target);
        migrator.username = 'orient_migrator';
        migrator.password = migratorPassword;
        const runtime = new URL(target);
        runtime.username = 'orient_runtime_login';
        runtime.password = runtimePassword;
        const migrationEnv = { ORIENT_MIGRATION_DATABASE_URL: migrator.toString() };
        await exerciseRuntimeStartup(runtime.toString(), { expectedFailure: true });
        assert.equal((await admin.query("SELECT to_regclass('public.schema_migrations') AS ledger")).rows[0].ledger, null);
        const migrationStart = performance.now();
        await migratePostgres({ env: migrationEnv });
        const migrationMs = Number((performance.now() - migrationStart).toFixed(2));
        const tables = ['schema_migrations', 'executions', 'events', 'idempotency', 'checkpoints',
          'execution_resume_leases', 'workflows', 'workflow_leases', 'workflow_dispatch_claims',
          'approvals', 'worker_nodes', 'tenant_quota_limits', 'tenant_quota_reservations',
          'owner_chat_messages', 'owner_work_profiles'];
        // Only the actual provision + migrate commands grant runtime reads.
        let runtimePool;
        try {
          runtimePool = new Pool({ connectionString: runtime.toString() });
          const versions = (await runtimePool.query('SELECT version FROM public.schema_migrations ORDER BY version')).rows;
          assert.deepEqual(versions.map(row => row.version), MIGRATIONS.map(m => m.version));
          // Simulate a future owner-created relation in public outside the contract.
          const ownerClient = await admin.connect();
          try {
            await ownerClient.query('BEGIN');
            await ownerClient.query('SET LOCAL ROLE orient_owner');
            await ownerClient.query('CREATE TABLE public.runtime_unlisted_fixture (payload text)');
            await ownerClient.query('CREATE VIEW public.runtime_unlisted_view AS SELECT payload FROM public.runtime_unlisted_fixture');
            await ownerClient.query('COMMIT');
          } catch (error) {
            await ownerClient.query('ROLLBACK');
            throw error;
          } finally { ownerClient.release(); }
          for (const name of ['runtime_unlisted_fixture', 'runtime_unlisted_view']) {
            await assert.rejects(runtimePool.query('SELECT * FROM public.' + name), { code: '42501' });
          }
        } finally { if (runtimePool) await runtimePool.end(); }
        const catalogSql = `SELECT c.relname, c.relkind, c.relowner, c.relacl
          FROM pg_class c WHERE c.relnamespace='public'::regnamespace ORDER BY c.relname,c.relkind`;
        const ledgerSql = 'SELECT version, applied_at FROM public.schema_migrations ORDER BY version';
        const catalogBefore = (await admin.query(catalogSql)).rows;
        const ledgerBefore = (await admin.query(ledgerSql)).rows;
        await exerciseRuntimeStartup(runtime.toString());
        const load = await proveCallerReadContract(t, admin, runtime.toString());
        await t.test('bounded PostgreSQL load measures queueing and recovery across tenants', () => {
          assert.ok(load, 'missing PostgreSQL contention evidence');
          assert.equal(load.schemaVersion, MIGRATIONS.at(-1).version);
          assert.equal(load.tenants, 2);
          const soak = process.env.ORIENT_TEST_POSTGRES_SOAK === '1';
          assert.equal(load.requests, soak ? 19216 : 128);
          assert.equal(load.concurrency, 16);
          assert.equal(load.pauseMs, soak ? 250 : 0);
          assert.ok(load.elapsedMs >= (soak ? 300000 : 0));
          assert.equal(load.errors, 0);
          assert.equal(load.pool.limit, 2);
          assert.equal(load.pool.peakActive, 2);
          assert.ok(load.pool.peakWaiting > 0 && load.pool.peakWaiting <= load.concurrency - load.pool.limit);
          assert.equal(load.pool.checkouts, load.requests);
          assert.equal(load.pool.pendingAfter, 0);
          assert.equal(load.pool.checkedOutAfter, 0);
          assert.equal(load.lockTimeouts, 2);
          assert.equal(load.recoveryReads, 4);
          for (const sample of [load.latencyMs, load.pool.acquireMs]) {
            assert.ok(sample.p50 > 0 && sample.p50 <= sample.p95 && sample.p95 <= sample.p99);
          }
          assert.ok(load.throughputPerSec > 0 && load.peakRSSMiB > 0 && load.cpuMs >= 0);
          assert.ok(load.ledgerMs >= 0 && migrationMs >= 0);
          t.diagnostic('PostgreSQL read benchmark ' + JSON.stringify({ migrationMs, ...load }));
        });
        assert.deepEqual((await admin.query(catalogSql)).rows, catalogBefore);
        assert.deepEqual((await admin.query(ledgerSql)).rows, ledgerBefore);
        const privileges = (await admin.query(`SELECT c.relname,
          has_table_privilege('orient_runtime_login', c.oid, 'SELECT') AS sel,
          has_table_privilege('orient_runtime_login', c.oid, 'INSERT') AS ins,
          has_table_privilege('orient_runtime_login', c.oid, 'UPDATE') AS upd,
          has_table_privilege('orient_runtime_login', c.oid, 'DELETE') AS del
          FROM pg_class c WHERE c.relnamespace='public'::regnamespace AND c.relkind='r'`)).rows;
        assert.deepEqual(privileges.map(row => row.relname).sort(), [...tables, 'runtime_unlisted_fixture'].sort());
        for (const row of privileges) {
          assert.deepEqual([row.sel, row.ins, row.upd, row.del], [tables.includes(row.relname), false, false, false], row.relname);
        }
        const flags = (await admin.query(`SELECT has_schema_privilege('orient_runtime_login', 'public', 'CREATE') AS can_create,
          pg_has_role('orient_runtime_login', 'orient_owner', 'MEMBER') AS is_owner`)).rows[0];
        assert.deepEqual(flags, { can_create: false, is_owner: false });
        await t.test('a separate manifest writer advances one durable chain while Runtime has no access', async () => {
          const { proveTrustVersionStore } = require('../helpers/postgres-trust-version-store');
          await proveTrustVersionStore(admin, runtime);
        });
        // A repeated command leaves catalog ACLs and ledger timestamps unchanged.
        await migratePostgres({ env: migrationEnv });
        assert.deepEqual((await admin.query(catalogSql)).rows, catalogBefore);
        assert.deepEqual((await admin.query(ledgerSql)).rows, ledgerBefore);
        const unrelated = new Pool({ connectionString: runtime.toString() });
        try {
          await assert.rejects(unrelated.query('SELECT * FROM public.runtime_unlisted_fixture'), { code: '42501' });
          await assert.rejects(unrelated.query('SELECT * FROM public.runtime_unlisted_view'), { code: '42501' });
        } finally { await unrelated.end(); }
        // Simulate a missing permission in a disposable database; the product
        // command, never the test, repairs it.
        await admin.query('REVOKE SELECT ON public.schema_migrations FROM orient_runtime');
        await exerciseRuntimeStartup(runtime.toString(), {
          expectedFailure: true, failureMessage: /PostgreSQL runtime read permission is missing.*npm run db:migrate/
        });
        await migratePostgres({ env: migrationEnv });
        assert.deepEqual((await admin.query(catalogSql)).rows, catalogBefore);
        assert.deepEqual((await admin.query(ledgerSql)).rows, ledgerBefore);
        await admin.query('DELETE FROM public.schema_migrations WHERE version=$1', [MIGRATIONS.at(-1).version]);
        const behind = (await admin.query(ledgerSql)).rows;
        await exerciseRuntimeStartup(runtime.toString(), { expectedFailure: true });
        assert.deepEqual((await admin.query(ledgerSql)).rows, behind);
        assert.deepEqual((await admin.query(catalogSql)).rows, catalogBefore);
        // A table created in a later migration is deliberately removed. With a
        // current ledger, the helper must fail instead of silently skipping it.
        await migratePostgres({ env: migrationEnv });
        await admin.query('DROP TABLE public.owner_work_profiles');
        const brokenCatalog = (await admin.query(catalogSql)).rows;
        const brokenLedger = (await admin.query(ledgerSql)).rows;
        await assert.rejects(migratePostgres({ env: migrationEnv }), error =>
          error.code === 'PERSISTENCE_RUNTIME_READ_TABLE_MISSING' && error.message.includes('owner_work_profiles'));
        assert.deepEqual((await admin.query(catalogSql)).rows, brokenCatalog);
        assert.deepEqual((await admin.query(ledgerSql)).rows, brokenLedger);
        const cli = spawn(process.execPath, ['scripts/migrate-postgres.js'], {
          cwd: path.resolve(__dirname, '../..'), env: { ...process.env, ...migrationEnv },
          stdio: ['ignore', 'pipe', 'pipe']
        });
        let stderr = '';
        cli.stderr.on('data', data => { stderr += data; });
        cli.stdout.resume();
        assert.deepEqual(await once(cli, 'close'), [1, null]);
        assert.match(stderr, /PERSISTENCE_RUNTIME_READ_TABLE_MISSING.*owner_work_profiles/);
      } finally {
        await admin.end();
        await pool.query('DROP DATABASE ' + databaseName);
      }
    });

  } finally {
    const owned = await pool.query(`
      SELECT c.relname, c.relkind
      FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner
      WHERE r.rolname = ANY(ARRAY['orient_owner','orient_provisioner'])
        AND c.relnamespace = 'public'::regnamespace
        AND c.relkind IN ('r','S')
    `);
    for (const row of owned.rows) {
      const identifier = '"' + row.relname.replace(/"/g, '""') + '"';
      await pool.query('ALTER ' + (row.relkind === 'S' ? 'SEQUENCE' : 'TABLE') + ' public.' + identifier + ' OWNER TO postgres');
    }
    const existingRoles = await pool.query(
      'SELECT rolname FROM pg_roles WHERE rolname = ANY($1::text[])',
      [['orient_runtime_login', 'orient_migrator', 'orient_runtime', 'orient_owner']]
    );
    for (const row of existingRoles.rows) {
      const identifier = '"' + row.rolname.replace(/"/g, '""') + '"';
      await pool.query('DROP OWNED BY ' + identifier);
    }
    for (const role of ['orient_runtime_login', 'orient_migrator', 'orient_runtime', 'orient_owner']) {
      await pool.query('DROP ROLE IF EXISTS "' + role + '"');
    }
    await pool.end();
  }
});

test('CREATEROLE administrator provisions successfully when it owns the existing ORIENT objects', { skip: !enabled }, async () => {
  const adminPool = new Pool({ connectionString: process.env.DATABASE_URL, application_name: 'orient-createrole-test-admin' });
  const password = 'provisioner-secret-' + Date.now();
  let limitedPool;
  try {
    await adminPool.query(
      "CREATE ROLE orient_provisioner LOGIN CREATEROLE NOCREATEDB NOREPLICATION NOBYPASSRLS PASSWORD '" + password + "'"
    );
    const databaseName = new URL(process.env.DATABASE_URL).pathname.slice(1);
    const quotedDatabaseName = '"' + databaseName.replace(/"/g, '""') + '"';
    await adminPool.query('ALTER DATABASE ' + quotedDatabaseName + ' OWNER TO orient_provisioner');
    const applicationTables = [
      'schema_migrations','executions','events','idempotency','checkpoints','execution_evidence',
      'execution_resume_leases','workflows','workflow_leases','workflow_dispatch_claims',
      'approvals','worker_nodes','tenant_quota_limits','tenant_quota_reservations',
      'owner_chat_messages','owner_work_profiles'
    ];
    const existingTables = await adminPool.query(
      'SELECT tablename FROM pg_tables WHERE schemaname = $1 AND tablename = ANY($2::text[])',
      ['public', applicationTables]
    );
    for (const row of existingTables.rows) {
      await adminPool.query('ALTER TABLE public."' + row.tablename.replace(/"/g, '""') + '" OWNER TO orient_provisioner');
    }
    await adminPool.query('ALTER SEQUENCE public.workflow_lease_fencing_seq OWNER TO orient_provisioner');

    const limitedUrl = new URL(process.env.DATABASE_URL);
    limitedUrl.username = 'orient_provisioner';
    limitedUrl.password = password;
    limitedPool = new Pool({ connectionString: limitedUrl.toString(), application_name: 'orient-createrole-test' });

    await provisionPostgresRoles({
      pool: limitedPool,
      migratorPassword: 'migrator-secret-' + Date.now(),
      runtimePassword: 'runtime-secret-' + Date.now()
    });

    const membership = await adminPool.query(`
      SELECT
        pg_has_role('orient_migrator', 'orient_owner', 'MEMBER') AS migrator_owner,
        pg_has_role('orient_runtime_login', 'orient_runtime', 'MEMBER') AS runtime_group,
        pg_has_role('orient_runtime_login', 'orient_owner', 'MEMBER') AS runtime_owner,
        EXISTS (
          SELECT 1 FROM pg_auth_members m
          JOIN pg_roles granted ON granted.oid = m.roleid
          JOIN pg_roles member ON member.oid = m.member
          WHERE granted.rolname = 'orient_owner' AND member.rolname = 'orient_provisioner'
        ) AS provisioner_owner_membership
    `);
    assert.equal(membership.rows[0].migrator_owner, true);
    assert.equal(membership.rows[0].runtime_group, true);
    assert.equal(membership.rows[0].runtime_owner, false);
    assert.equal(membership.rows[0].provisioner_owner_membership, true);

    const ownership = await adminPool.query(`
      SELECT COUNT(*)::int AS count
      FROM pg_class c JOIN pg_roles r ON r.oid = c.relowner
      WHERE r.rolname = 'orient_owner'
        AND c.relnamespace = 'public'::regnamespace
        AND c.relname = ANY($1::text[])
    `, [['executions', 'schema_migrations', 'workflow_lease_fencing_seq']]);
    assert.equal(ownership.rows[0].count, 3);
  } finally {
    if (limitedPool) await limitedPool.end();
    // This scenario intentionally leaves its role and database-owner state in
    // the disposable PostgreSQL service container. The container is destroyed
    // when the integration job completes, avoiding brittle cleanup of the
    // grantor dependency graph that the test is specifically exercising.
    await adminPool.end();
  }
});
