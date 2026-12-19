'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { fail, readJson, ownership } = require('./deletion-files');

const postgresTables = [
  'tenant_quota_reservations', 'workflow_dispatch_claims', 'execution_resume_leases',
  'workflow_leases', 'worker_nodes', 'approvals', 'checkpoints', 'idempotency', 'events',
  'workflows', 'executions', 'owner_chat_messages', 'owner_work_profiles', 'tenant_quota_limits'
];

function skippedMaintenance(operation, tables, reason) {
  return { operation, tables: [], skipped: tables.map(table => ({ table, reason })) };
}

function reportMaintenanceError(stage, error) {
  const code = typeof error?.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(error.code)
    ? error.code : 'UNKNOWN';
  const message = typeof error?.message === 'string' ? error.message : 'No driver message available';
  const diagnostic = message
    .replace(/\bpostgres(?:ql)?:\/\/[^\s'"<>]+/gi, '[redacted database URL]')
    .replace(/\b(password|passfile|sslkey)\s*=\s*(?:'[^']*'|"[^"]*"|[^\s;,]+)/gi, '$1=[redacted]')
    .slice(0, 1024);
  try {
    process.stderr.write('orient-data: ' + stage + ' [' + code + '] ' + JSON.stringify(diagnostic) + '\n');
  } catch {
    // A diagnostic write must not interrupt cleanup after the database commit.
  }
}

function parse(value) {
  return readJson(Buffer.from(value ?? '{}'));
}

const sqliteTables = {
  approvals: row => [parse(row.metadata).tenantId],
  checkpoints: row => [parse(row.snapshot).tenantId, parse(row.snapshot).metadata?.tenantId],
  idempotency: row => [parse(row.payload).tenantId],
  events: row => {
    const recorded = parse(row.payload).data?.tenantId;
    // The SQLite migration synthesized a local tenant column for legacy events.
    return [recorded, recorded || row.tenant_id !== 'local' ? row.tenant_id : null];
  },
  workflow_leases: row => [parse(row.payload).metadata?.tenantId, parse(row.payload).tenantId],
  memories: row => [row.tenant_id, parse(row.payload).tenantId],
  memory_audit: row => [row.tenant_id, parse(row.payload).tenantId],
  workflows: row => [row.tenant_id, parse(row.payload).tenantId],
  executions: row => [parse(row.payload).metadata?.tenantId, parse(row.payload).tenantId]
};

function openSqlite(config, scope) {
  const file = path.join(config.agentDataDirectory, 'orient.db');
  try { fs.lstatSync(file); } catch (error) {
    if (error.code === 'ENOENT') {
      for (const suffix of ['-wal', '-shm', '-journal']) {
        try { fs.lstatSync(file + suffix); }
        catch (sidecarError) { if (sidecarError.code === 'ENOENT') continue; throw sidecarError; }
        fail('DATA_DELETE_RECOVERY_REQUIRED', 'SQLite sidecars exist without their database');
      }
      return null;
    }
    throw error;
  }
  for (const name of [file, file + '-wal', file + '-shm', file + '-journal']) {
    let stat;
    try { stat = fs.lstatSync(name); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid()) {
      fail('DATA_DELETE_DATABASE_UNSAFE', 'SQLite deletion requires an owned database with safe sidecars');
    }
  }

  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; BEGIN IMMEDIATE');
    const names = Object.keys(sqliteTables);
    const unexpected = db.prepare("SELECT name, type FROM sqlite_schema WHERE type='table' OR type='trigger'").all()
      .some(({ name, type }) => type === 'trigger' || (name !== 'schema_migrations' && !names.includes(name)));
    if (unexpected) fail('DATA_DELETE_DATABASE_SCHEMA_UNEXPECTED', 'SQLite contains an unrecognized table or trigger');

    function parents(table, key) {
      return new Map([...db.prepare('SELECT * FROM ' + table).iterate()]
        .map(row => [row[key], ownership(sqliteTables[table](row))]));
    }

    function collect() {
      const selective = scope.kind === 'tenant';
      const executions = selective ? parents('executions', 'execution_id') : new Map();
      const workflows = selective ? parents('workflows', 'workflow_id') : new Map();
      return names.map(name => {
        const hash = createHash('sha256');
        const ids = [];
        const records = db.prepare('SELECT rowid AS deletion_row, * FROM ' + name + ' ORDER BY rowid');
        records.setReadBigInts(true);
        for (const row of records.iterate()) {
          const executionId = name === 'idempotency' ? parse(row.payload).executionId : row.execution_id;
          if (selective && ownership([
            ...sqliteTables[name](row), executions.get(executionId), workflows.get(row.aggregate_id || row.workflow_id)
          ]) !== scope.tenantId) continue;
          ids.push(row.deletion_row);
          hash.update(JSON.stringify(row, (_key, value) => typeof value === 'bigint' ? value.toString() : value));
          hash.update('\n');
        }
        return { name, count: ids.length, fingerprint: hash.digest('hex'), ids };
      });
    }

    return {
      identity: 'sqlite:' + file,
      collect,
      remove(rows) {
        for (const { name, ids } of rows) {
          const statement = db.prepare('DELETE FROM ' + name + ' WHERE rowid=?');
          for (const id of ids) statement.run(id);
        }
      },
      commit(tables) {
        db.exec('COMMIT');
        let result = null;
        if (tables.length) {
          try {
            db.exec('VACUUM');
            result = { operation: 'VACUUM', tables, skipped: [] };
          } catch (error) {
            reportMaintenanceError('SQLite VACUUM', error);
            result = skippedMaintenance('VACUUM', tables, 'vacuum failed');
          }
        }
        const checkpoint = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
        if (checkpoint.busy) fail('DATA_DELETE_DATABASE_BUSY', 'SQLite could not checkpoint its write-ahead log');
        return result;
      },
      close() { db.close(); }
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

async function openPostgres(config, scope) {
  if (!config.databaseUrl) fail('DATA_DELETE_DATABASE_MISSING', 'Configure the PostgreSQL database before deletion');
  const { Client } = require('pg');
  const client = new Client({ connectionString: config.databaseUrl, connectionTimeoutMillis: 5000 });
  try {
    await client.connect();
    await client.query("BEGIN; SET LOCAL search_path TO pg_catalog; SET LOCAL lock_timeout='2s'; SET LOCAL row_security=OFF");
    const { rows: [target] } = await client.query(
      'SELECT current_database() AS name, oid, inet_server_addr() AS address, inet_server_port() AS port FROM pg_database WHERE datname=current_database()'
    );
    await client.query('LOCK TABLE ' + postgresTables.map(name => 'public.' + name).join(', ') + ' IN ACCESS EXCLUSIVE MODE NOWAIT');
    const other = await client.query("SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid() AND (backend_type='client backend' OR backend_type IS NULL) LIMIT 1");
    if (other.rowCount) fail('DATA_DELETE_DATABASE_BUSY', 'Stop all PostgreSQL clients and workers for this deployment before deletion');
    const triggers = await client.query(
      'SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=\'public\' AND c.relname=ANY($1) AND NOT t.tgisinternal LIMIT 1',
      [postgresTables]
    );
    if (triggers.rowCount) fail('DATA_DELETE_DATABASE_SCHEMA_UNEXPECTED', 'PostgreSQL deletion tables have a custom trigger');
    const sharedConstraints = await client.query(
      "SELECT 1 FROM pg_constraint f JOIN pg_class p ON p.oid=f.confrelid JOIN pg_namespace n ON n.oid=p.relnamespace JOIN pg_class c ON c.oid=f.conrelid WHERE f.contype='f' AND n.nspname='public' AND p.relname=ANY($1) AND NOT (p.relname='tenant_quota_limits' AND c.relname='tenant_quota_reservations' AND c.relnamespace=n.oid) LIMIT 1",
      [postgresTables]
    );
    if (sharedConstraints.rowCount) fail('DATA_DELETE_DATABASE_SCHEMA_UNEXPECTED', 'PostgreSQL deletion tables have an unexpected referencing constraint');
    const where = scope.kind === 'tenant' ? ' WHERE tenant_id=$1' : '';
    const parameters = where ? [scope.tenantId] : [];
    return {
      identity: 'postgres:' + JSON.stringify(target),
      async collect() {
        const plan = [];
        for (const name of postgresTables) {
          const { rows: [row] } = await client.query(
            "SELECT count(*) AS count, encode(sha256(convert_to(coalesce(string_agg(digest, '' ORDER BY digest), ''), 'UTF8')), 'hex') AS fingerprint FROM (SELECT encode(sha256(convert_to(to_jsonb(t)::text, 'UTF8')), 'hex') AS digest FROM public." + name + ' t' + where + ') records',
            parameters
          );
          plan.push({ name, count: Number(row.count), fingerprint: row.fingerprint });
        }
        return plan;
      },
      async remove(rows) {
        for (const { name, count } of rows) {
          if (!count) continue;
          const deleted = await client.query('DELETE FROM public.' + name + where, parameters);
          if (deleted.rowCount !== count) fail('DATA_DELETE_VERIFICATION_FAILED', 'PostgreSQL deletion count did not match its plan');
        }
      },
      async commit(tables) {
        await client.query('COMMIT');
        if (!tables.length) return null;
        let permitted;
        try {
          const { rows: [server] } = await client.query("SELECT current_setting('server_version_num')::int AS version");
          const maintain = server.version >= 170000 ? " OR pg_catalog.has_table_privilege(c.oid, 'MAINTAIN')" : '';
          const { rows } = await client.query(
            "SELECT c.relname AS name FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace " +
            "WHERE n.nspname='public' AND c.relname=ANY($1) AND (pg_catalog.pg_has_role(c.relowner, 'USAGE')" + maintain + ')',
            [tables]
          );
          await client.query("SET lock_timeout='2s'");
          permitted = new Set(rows.map(row => row.name));
        } catch (error) {
          reportMaintenanceError('PostgreSQL maintenance setup', error);
          return skippedMaintenance('VACUUM ANALYZE', tables, 'maintenance setup failed');
        }
        const completed = [];
        const skipped = [];
        for (const table of tables) {
          if (!permitted.has(table)) {
            skipped.push({ table, reason: 'insufficient maintenance privileges' });
            continue;
          }
          try {
            // The service derives these names from the locked, static table list.
            await client.query('VACUUM ANALYZE public.' + table);
            completed.push(table);
          } catch (error) {
            reportMaintenanceError('PostgreSQL VACUUM ANALYZE public.' + table, error);
            const reason = error.code === '42501' ? 'insufficient maintenance privileges' :
              (error.code === '55P03' ? 'table busy' : 'vacuum failed');
            skipped.push({ table, reason });
          }
        }
        return { operation: 'VACUUM ANALYZE', tables: completed, skipped };
      },
      close() { return client.end(); }
    };
  } catch (error) {
    await client.end().catch(() => {});
    throw error;
  }
}

async function openDeletionDatabase(config, scope) {
  if (config.persistenceMode === 'sqlite') return openSqlite(config, scope);
  if (config.persistenceMode === 'postgres') return openPostgres(config, scope);
  return null;
}

module.exports = openDeletionDatabase;
