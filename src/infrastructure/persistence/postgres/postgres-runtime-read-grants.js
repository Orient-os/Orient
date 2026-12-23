'use strict';

// The ORIENT repositories' current read surface; adding a relation requires an
// explicit contract review. Unlisted owner-created relations receive no grant.
const RUNTIME_READ_TABLES = Object.freeze([
  'schema_migrations', 'executions', 'events', 'idempotency', 'checkpoints',
  'execution_resume_leases', 'workflows', 'workflow_leases', 'workflow_dispatch_claims',
  'approvals', 'worker_nodes', 'tenant_quota_limits', 'tenant_quota_reservations',
  'owner_chat_messages', 'owner_work_profiles'
]);

function invalidRelation(code, table, reason) {
  return Object.assign(new Error('PostgreSQL runtime read table ' + table + ' ' + reason + '.'), { code, table });
}

// Called only under the verified migrator's transaction, after SET LOCAL ROLE
// orient_owner and the canonical migrations. No default privileges or DML.
async function grantRuntimeReadTables(client) {
  const { rows } = await client.query(`
    SELECT c.relname, c.relkind, r.rolname AS owner
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_catalog.pg_roles r ON r.oid = c.relowner
    WHERE n.nspname = 'public' AND c.relname = ANY($1::text[])
  `, [RUNTIME_READ_TABLES]);
  const byName = new Map(rows.map(row => [row.relname, row]));
  for (const table of RUNTIME_READ_TABLES) {
    const row = byName.get(table);
    if (!row) throw invalidRelation('PERSISTENCE_RUNTIME_READ_TABLE_MISSING', table, 'is missing');
    if (!['r', 'p'].includes(row.relkind) || row.owner !== 'orient_owner') {
      throw invalidRelation('PERSISTENCE_RUNTIME_READ_TABLE_INVALID', table, 'is not a table owned by orient_owner');
    }
  }
  // Identifiers come exclusively from the frozen, source-controlled list.
  await client.query('GRANT SELECT ON TABLE ' +
    RUNTIME_READ_TABLES.map(table => 'public.' + table).join(', ') + ' TO orient_runtime');
}

module.exports = { RUNTIME_READ_TABLES, grantRuntimeReadTables };
