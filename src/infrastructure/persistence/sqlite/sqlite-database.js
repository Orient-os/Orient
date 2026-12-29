'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const ensurePrivateStorageDirectory = require('../../filesystem/private-storage-directory');

const SCHEMA_VERSION = 3;
const BUSY_TIMEOUT_MS = 5000;
const SQLITE_BUSY = 5;
const walRetryWait = new Int32Array(new SharedArrayBuffer(4));
const SIDECAR_SUFFIXES = ['-wal', '-shm', '-journal'];

function storageError(message, code, cause) {
  const error = new Error(message, cause ? { cause } : undefined);
  error.code = code;
  return error;
}

function enableWal(connection) {
  const deadline = performance.now() + BUSY_TIMEOUT_MS;
  let delay = 10;
  let adjustedTimeout = false;
  try {
    for (;;) {
      try {
        return connection.prepare('PRAGMA journal_mode=WAL').get();
      } catch (error) {
        // SQLite may return BUSY without invoking its busy handler when
        // simultaneous journal-mode changes contend for an exclusive lock.
        const remaining = deadline - performance.now();
        if (error.code !== 'ERR_SQLITE_ERROR' || error.errcode !== SQLITE_BUSY || remaining <= 0) throw error;
        Atomics.wait(walRetryWait, 0, 0, Math.min(delay, remaining));
        const nextTimeout = Math.floor(deadline - performance.now());
        if (nextTimeout <= 0) throw error;
        connection.exec('PRAGMA busy_timeout=' + nextTimeout);
        adjustedTimeout = true;
        delay = Math.min(delay * 2, 80);
      }
    }
  } finally {
    if (adjustedTimeout) connection.exec('PRAGMA busy_timeout=' + BUSY_TIMEOUT_MS);
  }
}

// POSIX SQLite locks are process-associated. Opening and then closing an extra
// descriptor for an inode held by a live SQLite handle can release its locks.
// Track our file-backed connections and never open a descriptor for inspection.
const liveDatabases = new Set();
const hasPosixIdentity = process.platform !== 'win32' && typeof process.getuid === 'function';

function sameInode(left, right) {
  return left.dev === right.dev && left.ino === right.ino;
}

function hasLiveDatabase(filePath, stats) {
  return [...liveDatabases].some(live => live.filePath === filePath ||
    (stats && live.storageIdentity && sameInode(stats, live.storageIdentity)));
}

function disappeared(sidecar, cause) {
  return sidecar
    ? storageError('SQLite sidecar disappeared during security validation', 'SQLITE_SIDECAR_DISAPPEARED', cause)
    : storageError('SQLite storage file disappeared during security validation', 'SQLITE_STORAGE_FILE_MISSING', cause);
}

function inspectPath(filePath, { required, sidecar, observed }) {
  try {
    return fs.lstatSync(filePath, { bigint: true });
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    if (observed || required) throw disappeared(sidecar, error);
    return null;
  }
}

function assertFileIdentity(stats, { sidecar }) {
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw storageError('SQLite database and sidecars must be regular files',
      'SQLITE_STORAGE_FILE_TYPE_INVALID');
  }
  if (hasPosixIdentity && stats.uid !== BigInt(process.getuid())) {
    throw storageError('SQLite database and sidecars must be owned by the application user',
      'SQLITE_STORAGE_FILE_OWNER_INVALID');
  }
  if (sidecar && stats.nlink === 0n) throw disappeared(true);
  if (stats.nlink !== 1n) {
    throw storageError('SQLite database and sidecars must have exactly one hard link',
      'SQLITE_STORAGE_FILE_LINKS_INVALID');
  }
}

function assertSameFile(initial, current) {
  if (!sameInode(initial, current)) {
    throw storageError('SQLite storage inode changed during security validation',
      'SQLITE_STORAGE_FILE_INODE_CHANGED');
  }
}

function assertSecureMode(stats) {
  if (hasPosixIdentity && (stats.mode & 0o7777n) !== 0o600n) {
    throw storageError('SQLite file permissions are unsafe for a live or unrepairable connection',
      'SQLITE_STORAGE_FILE_PERMISSIONS_INVALID');
  }
}

// The only repair is on an existing, validated descriptor before a SQLite
// connection in this process can hold locks on this file (or its sidecars).
function repairMode(filePath, initial, options) {
  if (typeof fs.constants.O_NOFOLLOW !== 'number' ||
      typeof fs.constants.O_NONBLOCK !== 'number') {
    throw storageError('SQLite permission repair requires a safe descriptor',
      'SQLITE_STORAGE_FILE_PERMISSIONS_INVALID');
  }
  let descriptor;
  try {
    try {
      descriptor = fs.openSync(filePath,
        fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    } catch (error) {
      if (error.code === 'ENOENT') throw disappeared(options.sidecar, error);
      if (error.code === 'ELOOP') {
        throw storageError('SQLite storage path became a symbolic link',
          'SQLITE_STORAGE_FILE_TYPE_INVALID', error);
      }
      throw storageError('SQLite file permissions could not be secured',
        'SQLITE_STORAGE_FILE_PERMISSIONS_INVALID', error);
    }
    const opened = fs.fstatSync(descriptor, { bigint: true });
    assertFileIdentity(opened, options);
    assertSameFile(initial, opened);
    const current = inspectPath(filePath, { ...options, observed: true });
    assertFileIdentity(current, options);
    assertSameFile(opened, current);
    const beforeRepair = fs.fstatSync(descriptor, { bigint: true });
    assertFileIdentity(beforeRepair, options);
    assertSameFile(opened, beforeRepair);
    // No path-based chmod: the name could have changed since validation.
    try { fs.fchmodSync(descriptor, 0o600); }
    catch (error) {
      if (error.code === 'ENOENT') throw disappeared(options.sidecar, error);
      throw storageError('SQLite file permissions could not be secured',
        'SQLITE_STORAGE_FILE_PERMISSIONS_INVALID', error);
    }
    const repaired = fs.fstatSync(descriptor, { bigint: true });
    assertFileIdentity(repaired, options);
    assertSameFile(opened, repaired);
    assertSecureMode(repaired);
    const verified = inspectPath(filePath, { ...options, observed: true });
    assertFileIdentity(verified, options);
    assertSameFile(repaired, verified);
    assertSecureMode(verified);
    return verified;
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
}

function secureExistingFile(filePath, { required = false, sidecar = false, canRepair = () => false } = {}) {
  const options = { required, sidecar };
  const inspect = () => {
    const initial = inspectPath(filePath, { ...options, observed: false });
    if (!initial) return null;
    assertFileIdentity(initial, options);
    if (hasPosixIdentity && (initial.mode & 0o7777n) !== 0o600n) {
      if (!canRepair(initial)) assertSecureMode(initial);
      return repairMode(filePath, initial, options);
    }
    // Read-only lstat checks do not acquire or close a descriptor and so
    // preserve locks. A substituted inode is not an optional disappearance.
    const verified = inspectPath(filePath, { ...options, observed: true });
    assertFileIdentity(verified, options);
    assertSameFile(initial, verified);
    assertSecureMode(verified);
    return verified;
  };
  try { return inspect(); }
  catch (error) {
    if (!sidecar || error.code !== 'SQLITE_SIDECAR_DISAPPEARED') throw error;
    // A genuine sidecar can vanish when a different SQLite connection closes.
    // On Linux two back-to-back lookups can both see the same detached
    // inode while unlink still holds the parent directory lock. Directory
    // iteration takes that lock shared. Read one entry without trusting
    // its name or opening a descriptor on a SQLite file (POSIX locks).
    if (process.platform === 'linux') {
      const parent = fs.opendirSync(path.dirname(filePath), { bufferSize: 1 });
      try { parent.readSync(); } finally { parent.closeSync(); }
    }
    // One fresh, complete validation only; repeated churn fails distinctly.
    return inspect();
  }
}

function prepareNewDatabase(filePath) {
  if (hasLiveDatabase(filePath)) throw disappeared(false);
  let fd;
  try {
    fd = fs.openSync(filePath, fs.constants.O_WRONLY | fs.constants.O_CREAT |
      fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0), 0o600);
  } catch (error) {
    if (error.code === 'EEXIST') {
      return secureExistingFile(filePath, { required: true,
        canRepair: stats => !hasLiveDatabase(filePath, stats) });
    }
    throw error;
  }
  try {
    const created = fs.fstatSync(fd, { bigint: true });
    assertFileIdentity(created, { sidecar: false });
    const current = inspectPath(filePath, { required: true, sidecar: false, observed: true });
    assertFileIdentity(current, { sidecar: false });
    assertSameFile(created, current);
    if (hasPosixIdentity && (created.mode & 0o7777n) !== 0o600n) fs.fchmodSync(fd, 0o600);
    const verified = fs.fstatSync(fd, { bigint: true });
    assertFileIdentity(verified, { sidecar: false });
    assertSameFile(created, verified);
    assertSecureMode(verified);
    const result = inspectPath(filePath, { required: true, sidecar: false, observed: true });
    assertFileIdentity(result, { sidecar: false });
    assertSameFile(verified, result);
    assertSecureMode(result);
    return result;
  } finally { fs.closeSync(fd); }
}

const BASE_SCHEMA = [
  'CREATE TABLE IF NOT EXISTS memories (memory_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, scope TEXT NOT NULL, state TEXT NOT NULL, type TEXT NOT NULL, semantic_key TEXT, text TEXT NOT NULL, payload TEXT NOT NULL)',
  'CREATE INDEX IF NOT EXISTS idx_memories_tenant_scope ON memories(tenant_id, scope)',
  'CREATE INDEX IF NOT EXISTS idx_memories_semantic_key ON memories(tenant_id, scope, semantic_key)',
  'CREATE TABLE IF NOT EXISTS memory_audit (event_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, scope TEXT, memory_id TEXT, operation_id TEXT, occurred_at TEXT NOT NULL, payload TEXT NOT NULL)',
  'CREATE INDEX IF NOT EXISTS idx_memory_audit_operation ON memory_audit(tenant_id, scope, operation_id)',
  'CREATE INDEX IF NOT EXISTS idx_memory_audit_memory ON memory_audit(tenant_id, scope, memory_id)',
  'CREATE TABLE IF NOT EXISTS executions (execution_id TEXT PRIMARY KEY, payload TEXT NOT NULL, updated_at TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS events (event_id TEXT PRIMARY KEY, execution_id TEXT, goal_id TEXT, type TEXT NOT NULL, timestamp TEXT NOT NULL, payload TEXT NOT NULL)',
  'CREATE INDEX IF NOT EXISTS idx_events_execution ON events(execution_id)',
  'CREATE TABLE IF NOT EXISTS idempotency (key TEXT PRIMARY KEY, payload TEXT NOT NULL, status TEXT NOT NULL, updated_at TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS checkpoints (execution_id TEXT PRIMARY KEY, sequence INTEGER NOT NULL, checkpoint_id TEXT NOT NULL UNIQUE, reason TEXT NOT NULL, created_at TEXT NOT NULL, snapshot TEXT NOT NULL, snapshot_sha256 TEXT NOT NULL)',
  'CREATE TABLE IF NOT EXISTS workflows (workflow_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, state TEXT NOT NULL, updated_at TEXT NOT NULL, payload TEXT NOT NULL)',
  'CREATE INDEX IF NOT EXISTS idx_workflows_tenant_state ON workflows(tenant_id, state)',
  "CREATE INDEX IF NOT EXISTS idx_workflows_approval_execution ON workflows(tenant_id, json_extract(payload, '$.metadata.approvalExecutionId')) WHERE json_extract(payload, '$.metadata.approvalBlocked') = 1",
  'CREATE TABLE IF NOT EXISTS workflow_leases (workflow_id TEXT PRIMARY KEY, lease_id TEXT NOT NULL UNIQUE, worker_id TEXT NOT NULL, acquired_at TEXT NOT NULL, expires_at TEXT NOT NULL, payload TEXT NOT NULL)',
  'CREATE INDEX IF NOT EXISTS idx_workflow_leases_expiry ON workflow_leases(expires_at)',
  'CREATE TABLE IF NOT EXISTS approvals (approval_id TEXT PRIMARY KEY, execution_id TEXT NOT NULL, step INTEGER NOT NULL, plan_revision INTEGER NOT NULL, tool TEXT NOT NULL, capability TEXT NOT NULL, scope TEXT NOT NULL, issued_at TEXT NOT NULL, expires_at TEXT NOT NULL, used INTEGER NOT NULL DEFAULT 0, used_at TEXT, metadata TEXT NOT NULL)',
  'CREATE INDEX IF NOT EXISTS idx_approvals_execution ON approvals(execution_id)',
  'CREATE INDEX IF NOT EXISTS idx_approvals_expiry ON approvals(expires_at)'
].join(';\n');

class SecureSqliteDatabase {
  constructor(filePath) {
    if (typeof filePath !== 'string' || !filePath.trim()) throw new TypeError('filePath is required');
    this.connection = null;
    this.closed = false;
    this.filePath = ':memory:';
    this.storageIdentity = null;

    try {
      if (filePath !== ':memory:') {
        const requested = path.resolve(filePath);
        const basename = path.basename(requested);
        if (!basename || basename === '.' || basename === path.sep) {
          throw storageError('SQLite path must identify a file', 'SQLITE_STORAGE_PATH_INVALID');
        }
        const directory = ensurePrivateStorageDirectory(path.dirname(requested), {
          mode: 0o700, repairPermissions: true, create: true
        });
        this.filePath = path.join(directory, basename);
        this.storageIdentity = secureExistingFile(this.filePath, {
          canRepair: stats => !hasLiveDatabase(this.filePath, stats)
        });
        if (!this.storageIdentity && hasLiveDatabase(this.filePath)) throw disappeared(false);
        this.assertSidecarsSecure();
        if (!this.storageIdentity) {
          this.storageIdentity = prepareNewDatabase(this.filePath);
          this.assertSidecarsSecure();
        }
        const beforeOpen = secureExistingFile(this.filePath, { required: true });
        assertSameFile(this.storageIdentity, beforeOpen);
      }

      this.connection = new DatabaseSync(this.filePath);
      if (this.filePath !== ':memory:') liveDatabases.add(this);

      // DatabaseSync opens by path and does not accept a pre-opened descriptor
      // or O_NOFOLLOW. The private parent directory is the primary cross-UID
      // race boundary; this immediate post-open check detects path substitution.
      if (this.filePath !== ':memory:') {
        assertSameFile(this.storageIdentity, secureExistingFile(this.filePath, { required: true }));
        this.assertSidecarsSecure();
      }

      this.connection.exec('PRAGMA busy_timeout=' + BUSY_TIMEOUT_MS + '; PRAGMA foreign_keys=ON;');
      this.assertSupportedSchemaVersion();
      const journal = enableWal(this.connection);
      if (this.filePath !== ':memory:' &&
          String(journal?.journal_mode || '').toLowerCase() !== 'wal') {
        throw storageError('SQLite could not enable WAL journal mode', 'SQLITE_WAL_MODE_UNAVAILABLE');
      }
      if (this.filePath !== ':memory:') {
        assertSameFile(this.storageIdentity, secureExistingFile(this.filePath, { required: true }));
        this.assertSidecarsSecure();
      }

      this.initialize();
      if (this.filePath !== ':memory:') {
        assertSameFile(this.storageIdentity, secureExistingFile(this.filePath, { required: true }));
        this.assertSidecarsSecure();
      }
    } catch (error) {
      this.closed = true;
      if (this.connection) {
        try { this.connection.close(); liveDatabases.delete(this); }
        catch (closeError) {
          if (!error.cause) error.cause = closeError;
          else error.closeError = closeError;
        }
      }
      throw error;
    }
  }

  assertOpen() {
    if (this.closed || !this.connection) {
      throw storageError('SQLite database connection is closed', 'SQLITE_CONNECTION_CLOSED');
    }
  }

  assertSidecarsSecure() {
    if (this.filePath === ':memory:') return;
    for (const suffix of SIDECAR_SUFFIXES) {
      secureExistingFile(this.filePath + suffix, { sidecar: true,
        canRepair: () => !this.connection && !hasLiveDatabase(this.filePath, this.storageIdentity) });
    }
  }

  run(sql, params = []) {
    this.assertOpen();
    if (typeof sql !== 'string' || !sql.trim()) throw new TypeError('SQL statement is required');
    if (!Array.isArray(params)) throw new TypeError('SQL parameters must be an array');
    if (params.length === 0 && sql.trim().includes(';') &&
        sql.trim().split(';').filter(part => part.trim()).length > 1) {
      throw new TypeError('run() accepts one prepared statement; use exec() only for static SQL batches');
    }
    return this.connection.prepare(sql).run(...params);
  }

  #prepareQuery(sql, params) {
    this.assertOpen();
    if (typeof sql !== 'string' || !sql.trim()) throw new TypeError('SQL statement is required');
    if (!Array.isArray(params)) throw new TypeError('SQL parameters must be an array');
    return this.connection.prepare(sql);
  }

  query(sql, params = []) {
    return this.#prepareQuery(sql, params).all(...params);
  }

  iterate(sql, params = []) {
    return this.#prepareQuery(sql, params).iterate(...params);
  }

  exec(sql) {
    this.assertOpen();
    if (typeof sql !== 'string' || !sql.trim()) throw new TypeError('SQL batch is required');
    return this.connection.exec(sql);
  }

  transaction(statementsOrCallback) {
    this.assertOpen();
    if (typeof statementsOrCallback === 'function') {
      this.connection.exec('BEGIN IMMEDIATE;');
      try {
        const result = statementsOrCallback();
        this.connection.exec('COMMIT;');
        return result;
      } catch (error) {
        try { this.connection.exec('ROLLBACK;'); } catch {}
        throw error;
      }
    }

    const statements = statementsOrCallback;
    if (!Array.isArray(statements) || !statements.length) return;
    this.connection.exec('BEGIN IMMEDIATE;');
    try {
      for (const statement of statements) {
        if (typeof statement === 'string') {
          this.connection.exec(statement);
          continue;
        }
        if (!statement || typeof statement.sql !== 'string' ||
            !Array.isArray(statement.params || [])) {
          throw new TypeError('Transaction statements must be SQL strings or { sql, params } objects');
        }
        this.connection.prepare(statement.sql).run(...(statement.params || []));
      }
      this.connection.exec('COMMIT;');
    } catch (error) {
      try { this.connection.exec('ROLLBACK;'); } catch {}
      throw error;
    }
  }

  assertStorageSecure() {
    this.assertOpen();
    if (this.filePath !== ':memory:') {
      assertSameFile(this.storageIdentity, secureExistingFile(this.filePath, { required: true }));
      this.assertSidecarsSecure();
    }
  }

  close() {
    if (this.closed) return;
    // Preserve the live handle if SQLite refuses to close so callers can
    // release outstanding statements and retry instead of losing the handle.
    if (this.connection) this.connection.close();
    liveDatabases.delete(this);
    this.connection = null;
    this.closed = true;
  }
}

// Keep the runtime schema exactly as before; the separate conversation
// database uses the same hardened connection lifecycle, not this schema.
class SqliteDatabase extends SecureSqliteDatabase {
  assertSupportedSchemaVersion() {
    const migrationTable = this.connection.prepare(
      "SELECT 1 AS present FROM sqlite_master WHERE type='table' AND name='schema_migrations'"
    ).get();
    if (!migrationTable) return;
    const row = this.connection.prepare(
      'SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations'
    ).get();
    if (Number(row?.version || 0) > SCHEMA_VERSION) {
      throw storageError('SQLite schema is newer than this ORIENT version supports',
        'SQLITE_SCHEMA_VERSION_UNSUPPORTED');
    }
  }

  initialize() {
    this.transaction(() => {
      this.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)');
      const currentVersion = Number(
        this.query('SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations')[0].version
      );
      if (currentVersion > SCHEMA_VERSION) {
        throw storageError('SQLite schema is newer than this ORIENT version supports',
          'SQLITE_SCHEMA_VERSION_UNSUPPORTED');
      }

      this.exec(BASE_SCHEMA);
      if (currentVersion < 1) {
        this.run("INSERT INTO schema_migrations(version, applied_at) VALUES (1, datetime('now'))");
      }

      if (currentVersion < 2) {
        const eventColumns = new Set(this.query('PRAGMA table_info(events)').map(column => column.name));
        if (!eventColumns.has('tenant_id')) {
          this.exec("ALTER TABLE events ADD COLUMN tenant_id TEXT NOT NULL DEFAULT 'local'");
        }
        if (!eventColumns.has('aggregate_id')) this.exec('ALTER TABLE events ADD COLUMN aggregate_id TEXT');
        if (!eventColumns.has('sequence')) this.exec('ALTER TABLE events ADD COLUMN sequence INTEGER');

        this.exec([
          "UPDATE events SET tenant_id = COALESCE(json_extract(payload, '$.data.tenantId'), 'local'), aggregate_id = COALESCE(json_extract(payload, '$.aggregateId'), json_extract(payload, '$.workflowId')) WHERE aggregate_id IS NULL OR tenant_id IS NULL",
          'WITH ranked AS (SELECT event_id, ROW_NUMBER() OVER (PARTITION BY tenant_id, aggregate_id ORDER BY timestamp ASC, event_id ASC) AS next_sequence FROM events WHERE aggregate_id IS NOT NULL) UPDATE events SET sequence = (SELECT next_sequence FROM ranked WHERE ranked.event_id = events.event_id) WHERE aggregate_id IS NOT NULL AND sequence IS NULL',
          'CREATE INDEX IF NOT EXISTS idx_events_tenant_aggregate ON events(tenant_id, aggregate_id, sequence)',
          "CREATE INDEX IF NOT EXISTS idx_workflows_pending_publications ON workflows(tenant_id, updated_at) WHERE json_extract(payload, '$.metadata.approvalBlocked') = 1 AND CASE WHEN json_type(payload, '$.metadata.pendingPublications') = 'array' THEN json_array_length(payload, '$.metadata.pendingPublications') ELSE 0 END > 0",
          'CREATE UNIQUE INDEX IF NOT EXISTS idx_events_tenant_aggregate_sequence ON events(tenant_id, aggregate_id, sequence) WHERE aggregate_id IS NOT NULL AND sequence IS NOT NULL'
        ].join(';\n'));
        this.run("INSERT INTO schema_migrations(version, applied_at) VALUES (2, datetime('now'))");
      }
      if (currentVersion < 3) {
        this.exec('ALTER TABLE checkpoints ADD COLUMN resume_lease TEXT');
        this.run("INSERT INTO schema_migrations(version, applied_at) VALUES (3, datetime('now'))");
      }
      this.verifySchema();
    });
  }

  verifySchema() {
    const requiredTables = [
      'schema_migrations', 'memories', 'memory_audit', 'executions', 'events',
      'idempotency', 'checkpoints', 'workflows', 'workflow_leases', 'approvals'
    ];
    const tables = new Set(this.query("SELECT name FROM sqlite_master WHERE type='table'").map(row => row.name));
    for (const table of requiredTables) {
      if (!tables.has(table)) {
        throw storageError('SQLite schema is missing required table: ' + table, 'SQLITE_SCHEMA_INVALID');
      }
    }
    if (!this.query('PRAGMA table_info(checkpoints)').some(column => column.name === 'resume_lease')) {
      throw storageError('SQLite checkpoints missing resume_lease', 'SQLITE_SCHEMA_INVALID');
    }
    const eventColumns = new Set(this.query('PRAGMA table_info(events)').map(column => column.name));
    for (const column of ['tenant_id', 'aggregate_id', 'sequence']) {
      if (!eventColumns.has(column)) {
        throw storageError('SQLite events schema is missing required column: ' + column, 'SQLITE_SCHEMA_INVALID');
      }
    }
    const version = Number(
      this.query('SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations')[0].version
    );
    if (version !== SCHEMA_VERSION) {
      throw storageError('SQLite schema migration did not reach the expected version',
        'SQLITE_SCHEMA_VERSION_INCOMPLETE');
    }
  }
}

module.exports = SqliteDatabase;
module.exports.SecureSqliteDatabase = SecureSqliteDatabase;
