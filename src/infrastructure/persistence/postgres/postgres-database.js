const crypto = require('crypto');
const { assertPersistencePrincipal } = require('./persistence-principal');
const { assertMigrationDatabaseRole } = require('./assert-migration-database-role');
const { grantRuntimeReadTables } = require('./postgres-runtime-read-grants');
const { assertWorkerPersistencePrincipal } = require('../../../core/security/worker-persistence-principal');

const SCHEMA_MIGRATION_LOCK = 1407827128;

const BASE_SCHEMA = `
CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
CREATE TABLE IF NOT EXISTS executions (execution_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, payload JSONB NOT NULL, updated_at TIMESTAMPTZ NOT NULL);
CREATE INDEX IF NOT EXISTS idx_executions_tenant_updated ON executions(tenant_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_executions_tenant_goal ON executions(tenant_id, ((payload->>'goalId')));
CREATE TABLE IF NOT EXISTS events (event_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, execution_id TEXT, goal_id TEXT, type TEXT NOT NULL, timestamp TIMESTAMPTZ NOT NULL, payload JSONB NOT NULL);
CREATE INDEX IF NOT EXISTS idx_events_tenant_execution ON events(tenant_id, execution_id);
CREATE INDEX IF NOT EXISTS idx_events_tenant_goal ON events(tenant_id, goal_id);
CREATE INDEX IF NOT EXISTS idx_events_tenant_type ON events(tenant_id, type);
CREATE INDEX IF NOT EXISTS idx_events_tenant_timestamp ON events(tenant_id, timestamp);
CREATE TABLE IF NOT EXISTS idempotency (key TEXT NOT NULL, tenant_id TEXT NOT NULL, payload JSONB NOT NULL, status TEXT NOT NULL, updated_at TIMESTAMPTZ NOT NULL, PRIMARY KEY (tenant_id,key));
CREATE INDEX IF NOT EXISTS idx_idempotency_tenant ON idempotency(tenant_id);
CREATE TABLE IF NOT EXISTS checkpoints (execution_id TEXT NOT NULL, tenant_id TEXT NOT NULL, sequence BIGINT NOT NULL, checkpoint_id TEXT NOT NULL UNIQUE, reason TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL, snapshot JSONB NOT NULL, snapshot_sha256 TEXT NOT NULL, PRIMARY KEY (execution_id, sequence));
CREATE TABLE IF NOT EXISTS execution_resume_leases (execution_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, lease_id TEXT NOT NULL UNIQUE, acquired_at TIMESTAMPTZ NOT NULL, expires_at TIMESTAMPTZ NOT NULL); 
CREATE INDEX IF NOT EXISTS idx_execution_resume_leases_expiry ON execution_resume_leases(tenant_id, expires_at);
CREATE INDEX IF NOT EXISTS idx_checkpoints_tenant_execution ON checkpoints(tenant_id, execution_id, sequence DESC);
CREATE TABLE IF NOT EXISTS workflows (workflow_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, state TEXT NOT NULL, updated_at TIMESTAMPTZ NOT NULL, payload JSONB NOT NULL);
CREATE INDEX IF NOT EXISTS idx_workflows_tenant_state ON workflows(tenant_id, state);
CREATE INDEX IF NOT EXISTS idx_workflows_approval_execution ON workflows(tenant_id, ((payload->'metadata'->>'approvalExecutionId'))) WHERE payload->'metadata'->>'approvalBlocked'='true';
CREATE SEQUENCE IF NOT EXISTS workflow_lease_fencing_seq;
CREATE TABLE IF NOT EXISTS workflow_leases (workflow_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, lease_id TEXT NOT NULL UNIQUE, fencing_token BIGINT NOT NULL DEFAULT nextval('workflow_lease_fencing_seq'), worker_id TEXT NOT NULL, acquired_at TIMESTAMPTZ NOT NULL, expires_at TIMESTAMPTZ NOT NULL, payload JSONB NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS idx_workflow_leases_fencing ON workflow_leases(fencing_token);
CREATE INDEX IF NOT EXISTS idx_workflow_leases_expiry ON workflow_leases(tenant_id, expires_at);
CREATE TABLE IF NOT EXISTS approvals (approval_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, execution_id TEXT NOT NULL, step INTEGER NOT NULL, plan_revision INTEGER NOT NULL, tool TEXT NOT NULL, capability TEXT NOT NULL, scope JSONB NOT NULL, issued_at TIMESTAMPTZ NOT NULL, expires_at TIMESTAMPTZ NOT NULL, used BOOLEAN NOT NULL DEFAULT FALSE, used_at TIMESTAMPTZ, metadata JSONB NOT NULL);
CREATE INDEX IF NOT EXISTS idx_approvals_tenant_execution ON approvals(tenant_id, execution_id);
CREATE INDEX IF NOT EXISTS idx_approvals_tenant_expiry ON approvals(tenant_id, expires_at);
CREATE TABLE IF NOT EXISTS worker_nodes (
  tenant_id TEXT NOT NULL,
  worker_id TEXT NOT NULL,
  started_at TIMESTAMPTZ NOT NULL,
  heartbeat_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL,
  capabilities JSONB NOT NULL DEFAULT '[]'::jsonb,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  session_id TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (tenant_id, worker_id)
);
CREATE INDEX IF NOT EXISTS idx_worker_nodes_tenant_heartbeat ON worker_nodes(tenant_id, heartbeat_at);
CREATE INDEX IF NOT EXISTS idx_worker_nodes_tenant_expiry ON worker_nodes(tenant_id, expires_at);
CREATE TABLE IF NOT EXISTS tenant_quota_limits (tenant_id TEXT PRIMARY KEY, max_concurrent INTEGER NOT NULL, max_queued INTEGER NOT NULL, max_input_chars INTEGER NOT NULL, max_tool_input_chars INTEGER NOT NULL, max_retries INTEGER NOT NULL, updated_at TIMESTAMPTZ NOT NULL);
CREATE TABLE IF NOT EXISTS tenant_quota_reservations (tenant_id TEXT NOT NULL, workflow_id TEXT PRIMARY KEY, state TEXT NOT NULL CHECK (state IN ('QUEUED','RUNNING')), reserved_at TIMESTAMPTZ NOT NULL, expires_at TIMESTAMPTZ, fencing_token BIGINT, FOREIGN KEY (tenant_id) REFERENCES tenant_quota_limits(tenant_id) ON DELETE CASCADE);
CREATE INDEX IF NOT EXISTS idx_quota_reservations_tenant_state ON tenant_quota_reservations(tenant_id,state);
CREATE INDEX IF NOT EXISTS idx_quota_reservations_expiry ON tenant_quota_reservations(tenant_id,expires_at);
`;
const MIGRATIONS = [
  {version:1,sql:BASE_SCHEMA},
  {version:2,sql:`
    UPDATE idempotency SET tenant_id='local' WHERE tenant_id IS NULL;
    ALTER TABLE idempotency DROP CONSTRAINT IF EXISTS idempotency_pkey;
    ALTER TABLE idempotency ALTER COLUMN tenant_id SET NOT NULL;
    ALTER TABLE idempotency ADD CONSTRAINT idempotency_pkey PRIMARY KEY (tenant_id,key);
    ALTER TABLE checkpoints DROP CONSTRAINT IF EXISTS checkpoints_pkey;
    ALTER TABLE checkpoints ADD CONSTRAINT checkpoints_pkey PRIMARY KEY (execution_id,sequence);
    CREATE INDEX IF NOT EXISTS idx_checkpoints_latest ON checkpoints(execution_id,sequence DESC);
    CREATE INDEX IF NOT EXISTS idx_events_tenant_execution_timestamp ON events(tenant_id,execution_id,timestamp);
  `},
  {version:3,sql:`
    CREATE TABLE IF NOT EXISTS worker_nodes (
      tenant_id TEXT NOT NULL,
      worker_id TEXT NOT NULL,
      started_at TIMESTAMPTZ NOT NULL,
      heartbeat_at TIMESTAMPTZ NOT NULL,
      expires_at TIMESTAMPTZ NOT NULL,
      status TEXT NOT NULL,
      capabilities JSONB NOT NULL DEFAULT '[]'::jsonb,
      metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
      PRIMARY KEY (tenant_id, worker_id)
    );
    CREATE INDEX IF NOT EXISTS idx_worker_nodes_tenant_heartbeat ON worker_nodes(tenant_id, heartbeat_at);
    CREATE INDEX IF NOT EXISTS idx_worker_nodes_tenant_expiry ON worker_nodes(tenant_id, expires_at);
  `},
  {version:4,sql:`
    CREATE TABLE IF NOT EXISTS workflow_dispatch_claims (
      tenant_id TEXT NOT NULL,
      workflow_id TEXT NOT NULL,
      worker_id TEXT NOT NULL,
      worker_session_id TEXT NOT NULL DEFAULT '',
      claimed_at TIMESTAMPTZ NOT NULL,
      expires_at TIMESTAMPTZ NOT NULL,
      PRIMARY KEY (tenant_id, workflow_id)
    );
    CREATE INDEX IF NOT EXISTS idx_workflow_dispatch_claims_expiry
      ON workflow_dispatch_claims(tenant_id, expires_at);
    CREATE INDEX IF NOT EXISTS idx_workflow_dispatch_claims_worker
      ON workflow_dispatch_claims(tenant_id, worker_id, expires_at);
  `},  {version:5,sql:`
    ALTER TABLE tenant_quota_reservations ADD COLUMN IF NOT EXISTS fencing_token BIGINT;
  `},
  {version:6,sql:`
    CREATE TABLE IF NOT EXISTS execution_resume_leases (
      execution_id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      lease_id TEXT NOT NULL UNIQUE,
      acquired_at TIMESTAMPTZ NOT NULL,
      expires_at TIMESTAMPTZ NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_execution_resume_leases_expiry
      ON execution_resume_leases(tenant_id, expires_at);
  `},
  {version:7,sql:`
    CREATE TABLE IF NOT EXISTS owner_chat_messages (
      owner_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('user','assistant')),
      content TEXT NOT NULL CHECK (length(content) BETWEEN 1 AND 20000),
      created_at TIMESTAMPTZ NOT NULL,
      task_id TEXT,
      PRIMARY KEY (owner_id, message_id)
    );
    CREATE INDEX IF NOT EXISTS idx_owner_chat_messages_order
      ON owner_chat_messages(owner_id, created_at, message_id);
    CREATE INDEX IF NOT EXISTS idx_owner_chat_messages_task
      ON owner_chat_messages(owner_id, task_id) WHERE task_id IS NOT NULL;
  `},

  {version:8,sql:`
    CREATE TABLE IF NOT EXISTS owner_work_profiles (
      owner_id TEXT PRIMARY KEY,
      mode TEXT NOT NULL CHECK (mode IN ('standard','read-only-audit','plan-only')),
      working_preferences TEXT NOT NULL CHECK (length(working_preferences) <= 4000),
      updated_at TIMESTAMPTZ NOT NULL
    );
  `},


  {version:9,sql:`
    ALTER TABLE owner_chat_messages
      ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 'local';
    ALTER TABLE owner_work_profiles
      ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 'local';

    -- Keep the legacy local default until authenticated HTTP principal propagation
    -- is complete; all new tenant-aware callers must still pass tenant_id explicitly.

    ALTER TABLE owner_chat_messages
      DROP CONSTRAINT IF EXISTS owner_chat_messages_pkey;
    ALTER TABLE owner_chat_messages
      ADD CONSTRAINT owner_chat_messages_pkey
      PRIMARY KEY (tenant_id, owner_id, message_id);

    ALTER TABLE owner_work_profiles
      DROP CONSTRAINT IF EXISTS owner_work_profiles_pkey;
    ALTER TABLE owner_work_profiles
      ADD CONSTRAINT owner_work_profiles_pkey
      PRIMARY KEY (tenant_id, owner_id);

    DROP INDEX IF EXISTS idx_owner_chat_messages_order;
    DROP INDEX IF EXISTS idx_owner_chat_messages_task;
    CREATE INDEX IF NOT EXISTS idx_owner_chat_messages_tenant_order
      ON owner_chat_messages(tenant_id, owner_id, created_at, message_id);
    CREATE INDEX IF NOT EXISTS idx_owner_chat_messages_tenant_task
      ON owner_chat_messages(tenant_id, owner_id, task_id)
      WHERE task_id IS NOT NULL;
  `},

  {version:10,sql:`
    ALTER TABLE worker_nodes
      ADD COLUMN IF NOT EXISTS session_id TEXT NOT NULL DEFAULT '';
    ALTER TABLE workflow_dispatch_claims
      ADD COLUMN IF NOT EXISTS worker_session_id TEXT NOT NULL DEFAULT '';
    CREATE INDEX IF NOT EXISTS idx_worker_nodes_tenant_session
      ON worker_nodes(tenant_id, worker_id, session_id);
    CREATE INDEX IF NOT EXISTS idx_workflow_dispatch_claims_worker_session
      ON workflow_dispatch_claims(tenant_id, worker_id, worker_session_id, expires_at);
  `},

  {version:11,sql:`
    ALTER TABLE workflow_leases
      ADD COLUMN IF NOT EXISTS worker_session_id TEXT NOT NULL DEFAULT '';
    CREATE INDEX IF NOT EXISTS idx_workflow_leases_worker_session
      ON workflow_leases(tenant_id, worker_id, worker_session_id, expires_at);
  `},

  {version:12,sql:`
    ALTER TABLE events ADD COLUMN IF NOT EXISTS aggregate_id TEXT;
    ALTER TABLE events ADD COLUMN IF NOT EXISTS sequence BIGINT;
    UPDATE events
      SET tenant_id = COALESCE(payload->'data'->>'tenantId', tenant_id, 'local'),
          aggregate_id = COALESCE(payload->>'aggregateId', payload->>'workflowId')
      WHERE aggregate_id IS NULL;
    WITH ranked AS (
      SELECT event_id, ROW_NUMBER() OVER (
        PARTITION BY tenant_id, aggregate_id ORDER BY timestamp ASC, event_id ASC
      ) AS next_sequence
      FROM events WHERE aggregate_id IS NOT NULL
    )
    UPDATE events e SET sequence = ranked.next_sequence
      FROM ranked WHERE ranked.event_id=e.event_id AND e.sequence IS NULL;
    CREATE INDEX IF NOT EXISTS idx_events_tenant_aggregate
      ON events(tenant_id, aggregate_id, sequence);
    CREATE INDEX IF NOT EXISTS idx_workflows_pending_publications
      ON workflows(tenant_id, updated_at)
      WHERE payload->'metadata'->>'approvalBlocked'='true'
        AND CASE
          WHEN jsonb_typeof(payload->'metadata'->'pendingPublications')='array'
          THEN jsonb_array_length(payload->'metadata'->'pendingPublications')
          ELSE 0
        END > 0;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_events_tenant_aggregate_sequence
      ON events(tenant_id, aggregate_id, sequence)
      WHERE aggregate_id IS NOT NULL AND sequence IS NOT NULL;
  `},

];
class PostgresDatabase {
  constructor({pool,schema=null}={}) {
    if (!pool || typeof pool.query !== 'function') throw new TypeError('pool with query(sql, params) is required');
    this.pool=pool; this.schema=schema;
  }
  async initialize() {
    return this.#applyMigrations();
  }
  async migrateWithProvisionedRole() {
    return this.#applyMigrations({ useMigrationRole: true });
  }
  async checkSchemaWithProvisionedRole() {
    return this.#schemaTransaction({ useMigrationRole: true, readOnly: true }, client => this.#readMigrationLedger(client));
  }
  async checkSchemaForRuntime() {
    return this.#schemaTransaction({ useMigrationRole: false, readOnly: true }, client => this.#readMigrationLedger(client));
  }
  async #readMigrationLedger(client) {
    const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
    const exists = await client.query("SELECT to_regclass('public.schema_migrations') AS ledger");
    if (!exists.rows[0]?.ledger) {
      fail('PERSISTENCE_SCHEMA_NOT_INITIALIZED', 'The PostgreSQL migration ledger does not exist.');
    }
    const { rows } = await client.query('SELECT version FROM public.schema_migrations ORDER BY version');
    if (rows.length === 0) {
      fail('PERSISTENCE_SCHEMA_NOT_INITIALIZED', 'The PostgreSQL migration ledger is empty.');
    }
    const expected = MIGRATIONS.map(migration => migration.version);
    const currentVersion = rows.at(-1).version;
    if (currentVersion > expected.at(-1)) {
      fail('PERSISTENCE_SCHEMA_AHEAD', 'The PostgreSQL migration ledger is newer than this ORIENT version.');
    }
    if (rows.some((row, index) => row.version !== expected[index])) {
      fail('PERSISTENCE_SCHEMA_HISTORY_INVALID', 'The PostgreSQL migration ledger is not a known migration prefix.');
    }
    if (rows.length < expected.length) {
      fail('PERSISTENCE_SCHEMA_BEHIND', 'The PostgreSQL migration ledger has pending migrations.');
    }
    return { currentVersion };
  }
  async #schemaTransaction({ useMigrationRole, readOnly }, work) {
    const client = await this.pool.connect();
    try {
      await client.query(readOnly ? 'BEGIN READ ONLY' : 'BEGIN');
      if (useMigrationRole) {
        await assertMigrationDatabaseRole(client);
        await client.query('SET LOCAL ROLE orient_owner');
        await client.query('SET LOCAL search_path TO public');
      }
      if (readOnly) await client.query("SET LOCAL lock_timeout = '5s'");
      await client.query(
        readOnly ? 'SELECT pg_advisory_xact_lock_shared($1)' : 'SELECT pg_advisory_xact_lock($1)',
        [SCHEMA_MIGRATION_LOCK]
      );
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch {}
      throw error;
    } finally {
      client.release();
    }
  }
  async #applyMigrations({ useMigrationRole = false } = {}) {
    return this.#schemaTransaction({ useMigrationRole, readOnly: false }, async client => {
      await client.query(BASE_SCHEMA);
      const current=await client.query('SELECT COALESCE(MAX(version),0)::int AS version FROM schema_migrations');
      const version=Number(current.rows[0].version);
      if(version===0){
        for(const migration of MIGRATIONS.filter(m=>m.version>1)){
          await client.query(migration.sql);
        }
        await client.query('INSERT INTO schema_migrations(version) VALUES($1),($2),($3),($4),($5),($6),($7),($8),($9),($10),($11),($12)',[1,2,3,4,5,6,7,8,9,10,11,12]);
      } else {
        for(const migration of MIGRATIONS.filter(m=>m.version>version)){
          await client.query(migration.sql);
          await client.query('INSERT INTO schema_migrations(version) VALUES($1)',[migration.version]);
        }
      }
      if (useMigrationRole) await grantRuntimeReadTables(client);
    });
  }
  async query(text,values=[]){return this.pool.query(text,values);}
  async transaction(work){const client=await this.pool.connect();try{await client.query('BEGIN');const result=await work(client);await client.query('COMMIT');return result;}catch(error){try{await client.query('ROLLBACK');}catch{}throw error;}finally{client.release();}}
  async transactionWithPrincipal(principal, work) {
    const identity = assertPersistencePrincipal(principal);
    if (typeof work !== 'function') throw new TypeError('transaction work callback is required');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        "SELECT set_config('app.orient_tenant_id', $1, true), " +
        "set_config('app.orient_owner_id', $2, true), " +
        "set_config('app.orient_session_id', $3, true)",
        [identity.tenantId, identity.ownerId, identity.sessionId]
      );
      const result = await work(client, identity);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      throw error;
    } finally {
      client.release();
    }
  }
  async transactionWithWorkerPrincipal(principal, work, { requireLease = false } = {}) {
    const identity = assertWorkerPersistencePrincipal(principal, { requireLease });
    if (typeof work !== 'function') throw new TypeError('transaction work callback is required');
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        "SELECT set_config('app.orient_tenant_id', $1, true), " +
        "set_config('app.orient_worker_id', $2, true), " +
        "set_config('app.orient_worker_session_id', $3, true), " +
        "set_config('app.orient_worker_capabilities', $4, true), " +
        "set_config('app.orient_workflow_id', $5, true), " +
        "set_config('app.orient_workflow_lease_id', $6, true), " +
        "set_config('app.orient_workflow_fencing_token', $7, true)",
        [
          identity.tenantId,
          identity.workerId,
          identity.sessionId,
          JSON.stringify(identity.capabilities),
          identity.workflowId || '',
          identity.leaseId || '',
          identity.fencingToken === undefined ? '' : String(identity.fencingToken)
        ]
      );
      const result = await work(client, identity);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch (_) {}
      throw error;
    } finally {
      client.release();
    }
  }
  static json(value){return value===undefined?null:value;}
  static uuid(){return crypto.randomUUID();}
}
module.exports={PostgresDatabase,BASE_SCHEMA,MIGRATIONS,SCHEMA:BASE_SCHEMA};
