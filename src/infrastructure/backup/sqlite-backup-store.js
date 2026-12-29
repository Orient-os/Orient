'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { DatabaseSync } = require('node:sqlite');

const SCHEMA_VERSION = 3;
const BUSY_TIMEOUT_MS = 5000;
const REQUIRED_TABLES = Object.freeze([
  'schema_migrations', 'memories', 'memory_audit', 'executions', 'events',
  'idempotency', 'checkpoints', 'workflows', 'workflow_leases', 'approvals'
]);
const REQUIRED_TABLE_COLUMNS = Object.freeze({
  events: ['tenant_id', 'aggregate_id', 'sequence'],
  memories: ['memory_id', 'tenant_id', 'scope', 'state', 'type', 'semantic_key', 'text', 'payload'],
  memory_audit: ['event_id', 'tenant_id', 'scope', 'memory_id', 'operation_id', 'occurred_at', 'payload']
});
const TABLE_BY_KEY = Object.freeze({ memory: 'memories', audit: 'memory_audit' });

function fail(code, message, cause) {
  const error = new Error(message);
  error.code = code;
  if (cause) error.cause = cause;
  throw error;
}

function resolveDatabaseFile({ databaseFile, agentDataDirectory }) {
  if (databaseFile !== undefined && databaseFile !== null && databaseFile !== '') {
    if (typeof databaseFile !== 'string' || !path.isAbsolute(databaseFile)) {
      fail('BACKUP_DATA_ROOT_INVALID', 'The SQLite database path must be absolute');
    }
    return path.resolve(databaseFile);
  }
  if (typeof agentDataDirectory !== 'string' || !path.isAbsolute(agentDataDirectory)) {
    fail('BACKUP_DATA_ROOT_INVALID', 'The SQLite agent data directory must be absolute');
  }
  return path.join(path.resolve(agentDataDirectory), 'orient.db');
}

function assertNoSymlinkPath(target) {
  const resolved = path.resolve(target);
  const parsed = path.parse(resolved);
  let current = parsed.root;
  for (const segment of resolved.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    try {
      if (fs.lstatSync(current).isSymbolicLink()) {
        fail('BACKUP_SQLITE_FILE_UNSAFE', 'SQLite paths must not contain symbolic links');
      }
    } catch (error) {
      if (error.code === 'ENOENT') break;
      throw error;
    }
  }
}

function assertSecureSqliteFile(filePath, { required = true } = {}) {
  let stat;
  try {
    stat = fs.lstatSync(filePath);
  } catch (error) {
    if (error.code === 'ENOENT' && !required) return null;
    if (error.code === 'ENOENT') {
      fail('BACKUP_SQLITE_FILE_MISSING', 'The SQLite database file is missing: ' + filePath);
    }
    throw error;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    fail('BACKUP_SQLITE_FILE_UNSAFE', 'SQLite database files must be regular files: ' + filePath);
  }
  if (stat.nlink !== 1) {
    fail('BACKUP_SQLITE_FILE_UNSAFE', 'SQLite database files must have exactly one hard link: ' + filePath);
  }
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
    fail('BACKUP_SQLITE_FILE_UNSAFE', 'SQLite database files must be owned by the current user: ' + filePath);
  }
  if (process.platform !== 'win32' && (stat.mode & 0o7777) !== 0o600) {
    fail('BACKUP_SQLITE_FILE_UNSAFE', 'SQLite database files must have private 0600 permissions: ' + filePath);
  }
  return stat;
}

function assertNoUnresolvedSqliteArtifacts(filePath) {
  const sidecars = [
    ['-wal', 'BACKUP_SQLITE_WAL_UNRESOLVED', 'SQLite WAL data is unresolved; stop ORIENT cleanly before export or restore'],
    ['-shm', 'BACKUP_SQLITE_SIDECAR_UNRESOLVED', 'A SQLite shared-memory sidecar is unresolved; stop ORIENT cleanly before export or restore'],
    ['-journal', 'BACKUP_SQLITE_JOURNAL_UNRESOLVED', 'A SQLite rollback journal is unresolved; stop ORIENT cleanly before export or restore']
  ];
  for (const [suffix, code, message] of sidecars) {
    const sidecar = filePath + suffix;
    let stat;
    try {
      stat = fs.lstatSync(sidecar);
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1) {
      fail('BACKUP_SQLITE_FILE_UNSAFE', 'SQLite sidecars must be regular single-link files: ' + sidecar);
    }
    if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
      fail('BACKUP_SQLITE_FILE_UNSAFE', 'SQLite sidecars must be owned by the current user: ' + sidecar);
    }
    fail(code, message + ': ' + sidecar);
  }
}

function withImmutableDatabase(filePath, fn) {
  let db;
  try {
    db = new DatabaseSync(pathToFileURL(filePath).href + '?immutable=1', { readOnly: true });
  } catch (error) {
    fail('BACKUP_SQLITE_OPEN_FAILED', 'The SQLite database could not be opened read-only', error);
  }
  try {
    return fn(db);
  } catch (error) {
    if (error && typeof error.code === 'string' && error.code.startsWith('BACKUP_')) throw error;
    fail('BACKUP_SQLITE_READ_FAILED', 'The SQLite database could not be read safely', error);
  } finally {
    try { db.close(); } catch {}
  }
}

function verifySqliteSchema(db) {
  let tables;
  try {
    tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name));
  } catch (error) {
    fail('BACKUP_SQLITE_SCHEMA_INVALID', 'The SQLite schema could not be inspected', error);
  }
  if (!tables.has('schema_migrations')) {
    fail('BACKUP_SQLITE_SCHEMA_INVALID', 'The SQLite database has no schema migration ledger');
  }
  let version;
  try {
    version = Number(db.prepare('SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations').get().version);
  } catch (error) {
    fail('BACKUP_SQLITE_SCHEMA_INVALID', 'The SQLite schema migration ledger could not be read', error);
  }
  if (version !== 2 && version !== SCHEMA_VERSION) {
    fail('BACKUP_SQLITE_SCHEMA_INVALID',
      'The SQLite schema version is ' + version + '; backup and restore require version 2 or ' + SCHEMA_VERSION);
  }
  for (const table of REQUIRED_TABLES) {
    if (!tables.has(table)) {
      fail('BACKUP_SQLITE_SCHEMA_INVALID', 'The SQLite schema is missing required table: ' + table);
    }
  }
  const required = version === 2 ? REQUIRED_TABLE_COLUMNS :
    { ...REQUIRED_TABLE_COLUMNS, checkpoints: ['resume_lease'] };
  for (const [table, requiredColumns] of Object.entries(required)) {
    let columns;
    try {
      columns = new Set(db.prepare('PRAGMA table_info(' + table + ')').all().map(column => column.name));
    } catch (error) {
      fail('BACKUP_SQLITE_SCHEMA_INVALID', 'The SQLite ' + table + ' schema could not be inspected', error);
    }
    for (const column of requiredColumns) {
      if (!columns.has(column)) {
        fail('BACKUP_SQLITE_SCHEMA_INVALID', 'The SQLite ' + table + ' schema is missing required column: ' + column);
      }
    }
  }
}

function parseStoredRecord(payload, label) {
  if (typeof payload !== 'string') {
    fail('BACKUP_SQLITE_ROW_INVALID', label + ' payload is not text');
  }
  let record;
  try {
    record = JSON.parse(payload);
  } catch {
    fail('BACKUP_SQLITE_ROW_INVALID', label + ' payload is not valid JSON');
  }
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    fail('BACKUP_SQLITE_ROW_INVALID', label + ' payload must be a JSON object');
  }
  return record;
}

function serializeTable(db, key) {
  const table = TABLE_BY_KEY[key];
  if (!table) fail('BACKUP_SOURCE_INVALID', 'Unknown SQLite backup target');
  let rows;
  try {
    rows = db.prepare('SELECT payload FROM ' + table + ' ORDER BY rowid ASC').all();
  } catch (error) {
    fail('BACKUP_SQLITE_READ_FAILED', 'The SQLite table could not be read: ' + table, error);
  }
  const records = rows.map((row, index) => parseStoredRecord(row.payload, table + ' row ' + index));
  return Buffer.from(JSON.stringify(records) + '\n', 'utf8');
}

function readSqliteExportSources({ databaseFile, tenantId, maxEntryBytes, maxTotalBytes }) {
  if (typeof tenantId !== 'string' || !tenantId.trim()) {
    fail('BACKUP_SCOPE_INVALID', 'A configured default tenant is required');
  }
  const filePath = path.resolve(databaseFile);
  assertNoSymlinkPath(path.dirname(filePath));
  assertSecureSqliteFile(filePath, { required: true });
  assertNoUnresolvedSqliteArtifacts(filePath);
  return withImmutableDatabase(filePath, db => {
    verifySqliteSchema(db);
    const result = {};
    let total = 0;
    for (const [kind, table] of [['memory', 'memories'], ['audit', 'memory_audit']]) {
      let rows;
      try {
        rows = db.prepare('SELECT tenant_id, scope, payload FROM ' + table + ' ORDER BY rowid ASC').all();
      } catch (error) {
        fail('BACKUP_SQLITE_READ_FAILED', 'The SQLite table could not be read: ' + table, error);
      }
      const records = [];
      for (let index = 0; index < rows.length; index += 1) {
        const row = rows[index];
        if (row.tenant_id !== tenantId || row.scope !== 'personal') {
          fail('BACKUP_SCOPE_MISMATCH',
            table + ' row ' + index + ' has missing, untrusted, or out-of-scope ownership');
        }
        const record = parseStoredRecord(row.payload, table + ' row ' + index);
        if (record.tenantId !== tenantId || record.scope !== 'personal') {
          fail('BACKUP_SCOPE_MISMATCH',
            table + ' row ' + index + ' payload has missing, untrusted, or out-of-scope ownership');
        }
        records.push(record);
      }
      const bytes = Buffer.from(JSON.stringify(records) + '\n', 'utf8');
      if (bytes.length > maxEntryBytes) {
        fail('BACKUP_ENTRY_TOO_LARGE', table + ' exceeds the fixed 32 MiB payload limit');
      }
      total += bytes.length;
      if (total > maxTotalBytes) {
        fail('BACKUP_TOTAL_TOO_LARGE', 'The archive exceeds the 256 MiB total payload limit');
      }
      if (kind === 'memory') result.memoryBytes = bytes;
      else result.auditBytes = bytes;
    }
    return result;
  });
}

function inspectSqliteRestoreTarget({ databaseFile, tenantId }) {
  if (typeof tenantId !== 'string' || !tenantId.trim()) {
    fail('BACKUP_SCOPE_INVALID', 'A configured default tenant is required');
  }
  const filePath = path.resolve(databaseFile);
  assertNoSymlinkPath(path.dirname(filePath));
  assertSecureSqliteFile(filePath, { required: true });
  assertNoUnresolvedSqliteArtifacts(filePath);
  return withImmutableDatabase(filePath, db => {
    verifySqliteSchema(db);
    for (const table of ['memories', 'memory_audit']) {
      let count;
      try {
        count = Number(db.prepare('SELECT COUNT(*) AS count FROM ' + table).get().count);
      } catch (error) {
        fail('BACKUP_SQLITE_READ_FAILED', 'The SQLite table could not be read: ' + table, error);
      }
      if (count !== 0) {
        fail('BACKUP_TARGET_NOT_EMPTY', 'SQLite ' + table + ' must be empty before restore');
      }
    }
    return {
      databaseFile: filePath,
      snapshots: {
        memory: Buffer.from('[]\n', 'utf8'),
        audit: Buffer.from('[]\n', 'utf8')
      }
    };
  });
}

function openRestoreDatabase(databaseFile) {
  const filePath = path.resolve(databaseFile);
  assertNoSymlinkPath(path.dirname(filePath));
  const before = assertSecureSqliteFile(filePath, { required: true });
  assertNoUnresolvedSqliteArtifacts(filePath);
  let db;
  try {
    db = new DatabaseSync(filePath);
  } catch (error) {
    fail('BACKUP_SQLITE_OPEN_FAILED', 'The SQLite restore database could not be opened', error);
  }
  try {
    const after = assertSecureSqliteFile(filePath, { required: true });
    if (after.dev !== before.dev || after.ino !== before.ino) {
      fail('BACKUP_SQLITE_FILE_UNSAFE', 'The SQLite database path changed while it was being opened');
    }
    db.exec('PRAGMA busy_timeout=' + BUSY_TIMEOUT_MS + '; PRAGMA foreign_keys=ON;');
    verifySqliteSchema(db);
    return db;
  } catch (error) {
    try { db.close(); } catch {}
    throw error;
  }
}

function withRestoreDatabase(databaseFile, fn) {
  const db = openRestoreDatabase(databaseFile);
  try {
    return fn(db);
  } finally {
    try { db.close(); } catch {}
  }
}

function readSqliteTargetState({ databaseFile, key }) {
  return withRestoreDatabase(databaseFile, db => serializeTable(db, key));
}

function requiredString(record, field, label) {
  const value = record[field];
  if (typeof value !== 'string' || !value.length) {
    fail('BACKUP_SOURCE_INVALID', label + ' requires a non-empty string ' + field);
  }
  return value;
}

function optionalString(record, field, label) {
  const value = record[field];
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    fail('BACKUP_SOURCE_INVALID', label + ' has an invalid ' + field);
  }
  return value;
}

function writeSqliteTargetState({ databaseFile, tenantId, key, bytes }) {
  const table = TABLE_BY_KEY[key];
  if (!table) fail('BACKUP_SOURCE_INVALID', 'Unknown SQLite restore target');
  let records;
  try {
    records = JSON.parse(bytes.toString('utf8'));
  } catch {
    fail('BACKUP_SOURCE_INVALID', 'SQLite restore payload is not valid JSON');
  }
  if (!Array.isArray(records)) {
    fail('BACKUP_SOURCE_INVALID', 'SQLite restore payload must contain a JSON array');
  }
  const statements = records.map((record, index) => {
    const label = table + ' record ' + index;
    if (!record || typeof record !== 'object' || Array.isArray(record)) {
      fail('BACKUP_SOURCE_INVALID', label + ' is not a JSON object');
    }
    if (record.tenantId !== tenantId || record.scope !== 'personal') {
      fail('BACKUP_SCOPE_MISMATCH', label + ' has missing, untrusted, or out-of-scope ownership');
    }
    if (key === 'memory') {
      return {
        sql: 'INSERT INTO memories(memory_id, tenant_id, scope, state, type, semantic_key, text, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        params: [
          requiredString(record, 'id', label),
          tenantId,
          'personal',
          requiredString(record, 'state', label),
          requiredString(record, 'type', label),
          optionalString(record, 'semanticKey', label),
          requiredString(record, 'text', label),
          JSON.stringify(record)
        ]
      };
    }
    return {
      sql: 'INSERT INTO memory_audit(event_id, tenant_id, scope, memory_id, operation_id, occurred_at, payload) VALUES (?, ?, ?, ?, ?, ?, ?)',
      params: [
        requiredString(record, 'id', label),
        tenantId,
        'personal',
        optionalString(record, 'memoryId', label),
        optionalString(record, 'operationId', label),
        requiredString(record, 'occurredAt', label),
        JSON.stringify(record)
      ]
    };
  });
  return withRestoreDatabase(databaseFile, db => {
    let begun = false;
    try {
      db.exec('BEGIN IMMEDIATE;');
      begun = true;
      db.exec('DELETE FROM ' + table + ';');
      for (const statement of statements) {
        db.prepare(statement.sql).run(...statement.params);
      }
      const current = serializeTable(db, key);
      if (!current.equals(bytes)) {
        fail('BACKUP_RESTORE_APPLY_VERIFY_FAILED', 'A restored SQLite target did not match its staged payload');
      }
      db.exec('COMMIT;');
      begun = false;
    } catch (error) {
      if (begun) { try { db.exec('ROLLBACK;'); } catch {} }
      if (error && typeof error.code === 'string' && error.code.startsWith('BACKUP_')) throw error;
      fail('BACKUP_RESTORE_APPLY_VERIFY_FAILED', 'The SQLite restore write could not be committed', error);
    }
  });
}

module.exports = {
  resolveDatabaseFile,
  assertSecureSqliteFile,
  assertNoUnresolvedSqliteArtifacts,
  readSqliteExportSources,
  inspectSqliteRestoreTarget,
  readSqliteTargetState,
  writeSqliteTargetState,
  serializeTable,
  verifySqliteSchema
};
