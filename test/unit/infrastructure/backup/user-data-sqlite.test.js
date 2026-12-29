'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { DatabaseSync } = require('node:sqlite');

const SqlitePersistence =
  require('../../../../src/infrastructure/persistence/sqlite/sqlite-persistence');
const { makeArchive, MAGIC } =
  require('../../../../src/infrastructure/backup/data-export-service');
const {
  parseArchive, restoreArchive, validateJournal, DEFAULT_PROFILE, DEFAULT_CHAT
} = require('../../../../src/infrastructure/backup/data-restore-service');
const { runStartupRecoveryGate } =
  require('../../../../src/infrastructure/backup/startup-recovery-gate');

const TENANT = 'tenant-a';
const OWNER_PASSWORD = 'CurrentOwnerPassword123!';

function writePrivate(filePath, content) {
  fs.writeFileSync(filePath, content, { mode: 0o600 });
  fs.chmodSync(filePath, 0o600);
}

function createSourceFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-sqlite-source-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repoRoot = path.join(root, 'repo');
  const dataRoot = path.join(repoRoot, 'data');
  const agentDataDirectory = path.join(dataRoot, 'agent');
  const ownerDataRoot = path.join(repoRoot, '.orient-data');
  const outputDirectory = path.join(root, 'outside');
  fs.mkdirSync(ownerDataRoot, { recursive: true });
  fs.mkdirSync(outputDirectory, { recursive: true });
  const databaseFile = path.join(agentDataDirectory, 'orient.db');

  const profile = {
    version: 1, mode: 'plan-only', workingPreferences: 'sqlite profile preference', updatedAt: null
  };
  const chat = {
    version: 1,
    messages: [{
      id: 'message-1', role: 'user', content: 'sqlite conversation',
      createdAt: '2026-11-29T10:00:00.000Z', taskId: null
    }]
  };
  const profileBytes = Buffer.from(JSON.stringify(profile) + '\n', 'utf8');
  const chatBytes = Buffer.from(JSON.stringify(chat) + '\n', 'utf8');
  writePrivate(path.join(ownerDataRoot, 'owner-work-profile.json'), profileBytes);
  writePrivate(path.join(ownerDataRoot, 'owner-chat-conversation.json'), chatBytes);

  const persistence = new SqlitePersistence({ filePath: databaseFile });
  try {
    persistence.memory.insert({
      id: 'memory-1', tenantId: TENANT, scope: 'personal', type: 'fact',
      semanticKey: 'key-1', text: 'SQLite memory one'
    });
    persistence.memory.insert({
      id: 'memory-2', tenantId: TENANT, scope: 'personal', type: 'note',
      semanticKey: null, text: 'SQLite memory two'
    });
    persistence.memoryAudit.append({
      tenantId: TENANT, scope: 'personal', action: 'memory.created',
      memoryId: 'memory-1', operationId: 'operation-1',
      occurredAt: '2026-11-29T10:00:01.000Z'
    });
    persistence.executions.insert({
      executionId: 'execution-secret-marker',
      status: 'completed',
      metadata: { tenantId: TENANT, note: 'must never be exported' }
    });
  } finally {
    persistence.close();
  }
  fs.chmodSync(databaseFile, 0o600);
  return {
    root, repoRoot, dataRoot, agentDataDirectory, ownerDataRoot, outputDirectory,
    databaseFile, profile, chat, profileBytes, chatBytes
  };
}

function exportSqliteArchive(source, name = 'sqlite-source.orient', tenantId = TENANT) {
  const destination = path.join(source.outputDirectory, name);
  const result = makeArchive({
    repoRoot: source.repoRoot,
    ownerDataRoot: source.ownerDataRoot,
    tenantId,
    appVersion: 'test',
    destination,
    storageEngine: 'sqlite',
    databaseFile: source.databaseFile
  });
  return { destination, result };
}

function decodeArchive(archivePath) {
  const bytes = fs.readFileSync(archivePath);
  assert.equal(bytes.subarray(0, MAGIC.length).toString('ascii'), 'ORIENTUE1');
  const manifestLength = bytes.readUInt32BE(MAGIC.length);
  const manifestStart = MAGIC.length + 4;
  const manifest = JSON.parse(
    bytes.subarray(manifestStart, manifestStart + manifestLength).toString('utf8'));
  let cursor = manifestStart + manifestLength;
  const payloads = new Map();
  for (const entry of manifest.entries) {
    payloads.set(entry.name, bytes.subarray(cursor, cursor + entry.size));
    cursor += entry.size;
  }
  assert.equal(cursor, bytes.length - 32);
  return { bytes, manifest, payloads };
}

function encodeArchive({ manifest, payloads }) {
  const manifestBytes = Buffer.from(JSON.stringify(manifest), 'utf8');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(manifestBytes.length, 0);
  const parts = [MAGIC, length, manifestBytes];
  for (const entry of manifest.entries) parts.push(payloads.get(entry.name));
  const body = Buffer.concat(parts);
  const digest = crypto.createHash('sha256').update(body).digest();
  return Buffer.concat([body, digest]);
}

function rewriteArchiveWithDuplicateAudit(archivePath, destination) {
  const decoded = decodeArchive(archivePath);
  const auditName = 'memory-audit.json';
  const records = JSON.parse(decoded.payloads.get(auditName).toString('utf8'));
  const duplicateBytes = Buffer.from(JSON.stringify([...records, records[0]]) + '\n', 'utf8');
  const entries = decoded.manifest.entries.map(entry => entry.name === auditName
    ? {
        ...entry,
        size: duplicateBytes.length,
        sha256: crypto.createHash('sha256').update(duplicateBytes).digest('hex')
      }
    : entry);
  decoded.payloads.set(auditName, duplicateBytes);
  const manifest = { ...decoded.manifest, entries };
  writePrivate(destination, encodeArchive({ manifest, payloads: decoded.payloads }));
}

function createTargetFixture(t, name) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-sqlite-target-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repoRoot = path.join(root, 'repo');
  const dataRoot = path.join(repoRoot, 'data');
  const agentDataDirectory = path.join(dataRoot, 'agent');
  const ownerDataRoot = path.join(repoRoot, '.orient-data');
  fs.mkdirSync(agentDataDirectory, { recursive: true });
  fs.mkdirSync(ownerDataRoot, { recursive: true });
  const databaseFile = path.join(agentDataDirectory, 'orient.db');
  const persistence = new SqlitePersistence({ filePath: databaseFile });
  persistence.close();
  const salt = Buffer.alloc(16, 7);
  const passwordHash = crypto.scryptSync(OWNER_PASSWORD, salt, 64).toString('hex') +
    ':' + salt.toString('hex');
  const identityPath = path.join(ownerDataRoot, 'owner.json');
  writePrivate(identityPath, JSON.stringify({
    version: 1, username: 'Admin', email: 'owner@example.test',
    passwordHash, mustChangePassword: false, sessions: [], loginFailures: []
  }) + '\n');
  return {
    root, repoRoot, dataRoot, agentDataDirectory, ownerDataRoot,
    databaseFile, dataFile: path.join(dataRoot, 'memories.json'),
    identityPath, password: OWNER_PASSWORD, identityBytes: fs.readFileSync(identityPath),
    profilePath: path.join(ownerDataRoot, 'owner-work-profile.json'),
    chatPath: path.join(ownerDataRoot, 'owner-chat-conversation.json')
  };
}

function readSqliteSnapshot(databaseFile) {
  const db = new DatabaseSync(pathToFileURL(databaseFile).href + '?immutable=1', { readOnly: true });
  try {
    const memories = db.prepare(
      'SELECT memory_id, tenant_id, scope, state, type, semantic_key, text, payload FROM memories ORDER BY rowid ASC'
    ).all().map(row => ({ ...row }));
    const audit = db.prepare(
      'SELECT event_id, tenant_id, scope, memory_id, operation_id, occurred_at, payload FROM memory_audit ORDER BY rowid ASC'
    ).all().map(row => ({ ...row }));
    const counts = { ...(db.prepare(
      'SELECT (SELECT COUNT(*) FROM executions) AS executions, (SELECT COUNT(*) FROM events) AS events, ' +
      '(SELECT COUNT(*) FROM workflows) AS workflows, (SELECT COUNT(*) FROM approvals) AS approvals, ' +
      '(SELECT COUNT(*) FROM checkpoints) AS checkpoints'
    ).get()) };
    const schemaVersion = Number(
      db.prepare('SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations').get().version);
    return { memories, audit, counts, schemaVersion };
  } finally {
    db.close();
  }
}

function sqliteRestoreContext(target) {
  return {
    repoRoot: target.repoRoot,
    ownerDataRoot: target.ownerDataRoot,
    dataFile: target.dataFile,
    agentDataDirectory: target.agentDataDirectory,
    tenantId: TENANT,
    storageEngine: 'sqlite',
    databaseFile: target.databaseFile
  };
}

function listRestoreReceipts(agentDataDirectory) {
  const stageRoot = path.join(agentDataDirectory, '.orient-restore');
  if (!fs.existsSync(stageRoot)) return [];
  return fs.readdirSync(stageRoot)
    .map(name => path.join(stageRoot, name, 'final-journal.json'))
    .filter(file => fs.existsSync(file));
}

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  return '{' + Object.keys(value).sort()
    .map(key => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}';
}

test('SQLite export writes the four allowlisted payloads and leaves the database untouched', t => {
  if (process.platform !== 'linux') return t.skip('export v1 supports native Linux only');
  const source = createSourceFixture(t);
  // Snapshot one opened inode at a time, outside the lifetime of the
  // SQLite connection. A pathname stat followed by a pathname read could
  // compare metadata and bytes from different files.
  const snapshot = () => {
    const fd = fs.openSync(source.databaseFile, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const stat = fs.fstatSync(fd);
      assert.equal(stat.isFile(), true);
      assert.equal(stat.nlink, 1);
      const bytes = fs.readFileSync(fd);
      const afterRead = fs.fstatSync(fd);
      assert.equal(afterRead.dev, stat.dev);
      assert.equal(afterRead.ino, stat.ino);
      assert.equal(afterRead.size, stat.size);
      assert.equal(afterRead.mtimeMs, stat.mtimeMs);
      return { stat, bytes };
    } finally {
      fs.closeSync(fd);
    }
  };
  const before = snapshot();
  const { destination, result } = exportSqliteArchive(source);
  assert.equal(result.entries, 4);
  const decoded = decodeArchive(destination);
  assert.deepEqual(decoded.manifest.entries.map(entry => entry.name), [
    'memories.json', 'memory-audit.json', 'owner-work-profile.json', 'owner-chat-conversation.json'
  ]);
  const memories = JSON.parse(decoded.payloads.get('memories.json').toString('utf8'));
  const audit = JSON.parse(decoded.payloads.get('memory-audit.json').toString('utf8'));
  assert.deepEqual(memories.map(item => item.id), ['memory-1', 'memory-2']);
  assert.deepEqual(memories.map(item => item.tenantId), [TENANT, TENANT]);
  assert.deepEqual(memories.map(item => item.scope), ['personal', 'personal']);
  assert.equal(audit[0].action, 'memory.created');
  assert.equal(audit[0].tenantId, TENANT);
  assert.equal(audit[0].scope, 'personal');
  assert.deepEqual(JSON.parse(decoded.payloads.get('owner-work-profile.json').toString('utf8')),
    source.profile);
  assert.deepEqual(JSON.parse(decoded.payloads.get('owner-chat-conversation.json').toString('utf8')),
    source.chat);
  assert.equal(decoded.bytes.includes(Buffer.from('execution-secret-marker')), false);
  const after = snapshot();
  assert.deepEqual(after.bytes, before.bytes);
  assert.equal(after.stat.dev, before.stat.dev);
  assert.equal(after.stat.ino, before.stat.ino);
  assert.equal(after.stat.mtimeMs, before.stat.mtimeMs);
  assert.equal(fs.existsSync(source.databaseFile + '-wal'), false);
  assert.equal(fs.existsSync(source.databaseFile + '-shm'), false);
});

test('SQLite export rejects tenant, scope, and payload ownership mismatches without filtering', t => {
  if (process.platform !== 'linux') return t.skip('export v1 supports native Linux only');
  const source = createSourceFixture(t);
  const db = new DatabaseSync(source.databaseFile);
  const foreignRecord = {
    id: 'memory-foreign', tenantId: 'tenant-b', scope: 'personal',
    state: 'active', type: 'fact', semanticKey: null, text: 'foreign memory'
  };
  db.prepare(
    'INSERT INTO memories(memory_id, tenant_id, scope, state, type, semantic_key, text, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  ).run(foreignRecord.id, 'tenant-b', 'personal', 'active', 'fact', null, foreignRecord.text,
    JSON.stringify(foreignRecord));
  db.close();
  const destination = path.join(source.outputDirectory, 'scope-mismatch.orient');
  assert.throws(() => makeArchive({
    repoRoot: source.repoRoot, ownerDataRoot: source.ownerDataRoot, tenantId: TENANT,
    appVersion: 'test', destination, storageEngine: 'sqlite', databaseFile: source.databaseFile
  }), { code: 'BACKUP_SCOPE_MISMATCH' });
  assert.equal(fs.existsSync(destination), false);

  const second = createSourceFixture(t);
  const secondDb = new DatabaseSync(second.databaseFile);
  secondDb.prepare('UPDATE memory_audit SET tenant_id = ? WHERE event_id IS NOT NULL')
    .run('tenant-b');
  secondDb.close();
  const secondDestination = path.join(second.outputDirectory, 'audit-mismatch.orient');
  assert.throws(() => makeArchive({
    repoRoot: second.repoRoot, ownerDataRoot: second.ownerDataRoot, tenantId: TENANT,
    appVersion: 'test', destination: secondDestination, storageEngine: 'sqlite',
    databaseFile: second.databaseFile
  }), { code: 'BACKUP_SCOPE_MISMATCH' });
  assert.equal(fs.existsSync(secondDestination), false);
});

test('SQLite export rejects unresolved sidecars and unsafe database files before writing', t => {
  if (process.platform !== 'linux') return t.skip('export v1 supports native Linux only');
  const source = createSourceFixture(t);
  const destination = path.join(source.outputDirectory, 'unsafe.orient');
  writePrivate(source.databaseFile + '-wal', 'unresolved wal');
  assert.throws(() => exportSqliteArchive(source, 'wal.orient'), {
    code: 'BACKUP_SQLITE_WAL_UNRESOLVED'
  });
  fs.unlinkSync(source.databaseFile + '-wal');

  fs.chmodSync(source.databaseFile, 0o644);
  assert.throws(() => exportSqliteArchive(source, 'mode.orient'), {
    code: 'BACKUP_SQLITE_FILE_UNSAFE'
  });
  fs.chmodSync(source.databaseFile, 0o600);

  fs.linkSync(source.databaseFile, source.databaseFile + '.hardlink');
  assert.throws(() => exportSqliteArchive(source, 'link.orient'), {
    code: 'BACKUP_SQLITE_FILE_UNSAFE'
  });
  fs.unlinkSync(source.databaseFile + '.hardlink');

  const original = source.databaseFile + '.original';
  fs.renameSync(source.databaseFile, original);
  fs.symlinkSync(original, source.databaseFile);
  assert.throws(() => exportSqliteArchive(source, 'symlink.orient'), {
    code: 'BACKUP_SQLITE_FILE_UNSAFE'
  });
  fs.unlinkSync(source.databaseFile);
  fs.renameSync(original, source.databaseFile);
  assert.equal(fs.existsSync(destination), false);
  assert.deepEqual(fs.readdirSync(source.outputDirectory), []);
});

test('SQLite restore rejects missing, incompatible, unsafe, and non-empty target databases', t => {
  if (process.platform !== 'linux') return t.skip('restore v1 supports native Linux only');
  const source = createSourceFixture(t);
  source.archivePath = exportSqliteArchive(source).destination;

  const missing = createTargetFixture(t, 'missing');
  fs.unlinkSync(missing.databaseFile);
  assert.throws(() => restoreArchive({
    ...sqliteRestoreContext(missing), archivePath: source.archivePath, password: missing.password
  }), { code: 'BACKUP_SQLITE_FILE_MISSING' });
  assert.equal(fs.existsSync(missing.databaseFile), false);
  assert.equal(fs.existsSync(missing.dataFile), false);

  const incompatible = createTargetFixture(t, 'incompatible');
  const badDb = new DatabaseSync(incompatible.databaseFile);
  badDb.exec('DELETE FROM schema_migrations WHERE version >= 2;');
  badDb.close();
  fs.chmodSync(incompatible.databaseFile, 0o600);
  assert.throws(() => restoreArchive({
    ...sqliteRestoreContext(incompatible), archivePath: source.archivePath,
    password: incompatible.password
  }), { code: 'BACKUP_SQLITE_SCHEMA_INVALID' });
  assert.equal(readSqliteSnapshot(incompatible.databaseFile).memories.length, 0);

  const nonEmpty = createTargetFixture(t, 'non-empty');
  const seed = new SqlitePersistence({ filePath: nonEmpty.databaseFile });
  try {
    seed.memory.insert({
      id: 'existing-memory', tenantId: TENANT, scope: 'personal',
      type: 'fact', text: 'must survive rejection'
    });
  } finally {
    seed.close();
  }
  assert.throws(() => restoreArchive({
    ...sqliteRestoreContext(nonEmpty), archivePath: source.archivePath,
    password: nonEmpty.password
  }), { code: 'BACKUP_TARGET_NOT_EMPTY' });
  assert.deepEqual(readSqliteSnapshot(nonEmpty.databaseFile).memories.map(row => row.memory_id),
    ['existing-memory']);
  assert.equal(fs.existsSync(nonEmpty.profilePath), false);

  const sidecar = createTargetFixture(t, 'sidecar');
  writePrivate(sidecar.databaseFile + '-wal', 'unresolved wal');
  assert.throws(() => restoreArchive({
    ...sqliteRestoreContext(sidecar), archivePath: source.archivePath, password: sidecar.password
  }), { code: 'BACKUP_SQLITE_WAL_UNRESOLVED' });
  assert.equal(fs.readFileSync(sidecar.databaseFile + '-wal', 'utf8'), 'unresolved wal');
  assert.equal(fs.existsSync(sidecar.profilePath), false);

  const wrongPassword = createTargetFixture(t, 'wrong-password');
  assert.throws(() => restoreArchive({
    ...sqliteRestoreContext(wrongPassword), archivePath: source.archivePath,
    password: 'WrongOwnerPassword123!'
  }), { code: 'BACKUP_OWNER_PASSWORD_REJECTED' });
  assert.equal(readSqliteSnapshot(wrongPassword.databaseFile).memories.length, 0);
  assert.equal(fs.existsSync(path.join(wrongPassword.agentDataDirectory, 'restore-journal.json')), false);
});

test('SQLite restore populates only memory tables and owner files with durable receipt', t => {
  if (process.platform !== 'linux') return t.skip('restore v1 supports native Linux only');
  const source = createSourceFixture(t);
  source.archivePath = exportSqliteArchive(source).destination;
  const target = createTargetFixture(t, 'roundtrip');
  const targetSeeder = new SqlitePersistence({ filePath: target.databaseFile });
  try {
    targetSeeder.executions.insert({
      executionId: 'target-execution-keep', status: 'completed',
      metadata: { tenantId: TENANT }
    });
  } finally {
    targetSeeder.close();
  }
  const result = restoreArchive({
    ...sqliteRestoreContext(target),
    archivePath: source.archivePath,
    password: target.password
  });
  assert.equal(result.ok, true);
  assert.equal(result.restoredTargets, 4);
  assert.equal(fs.existsSync(result.receiptPath), true);
  assert.equal(fs.existsSync(path.join(target.agentDataDirectory, 'restore-journal.json')), false);
  assert.equal(fs.existsSync(target.dataFile), false);
  assert.equal(fs.existsSync(path.join(target.agentDataDirectory, 'memory-audit.json')), false);
  assert.deepEqual(fs.readFileSync(target.identityPath), target.identityBytes);
  assert.deepEqual(fs.readFileSync(target.profilePath), source.profileBytes);
  assert.deepEqual(fs.readFileSync(target.chatPath), source.chatBytes);

  const snapshot = readSqliteSnapshot(target.databaseFile);
  assert.equal(snapshot.schemaVersion, 3);
  assert.deepEqual(snapshot.memories.map(row => row.memory_id), ['memory-1', 'memory-2']);
  assert.deepEqual(snapshot.memories.map(row => row.tenant_id), [TENANT, TENANT]);
  assert.deepEqual(snapshot.memories.map(row => row.scope), ['personal', 'personal']);
  assert.equal(snapshot.memories[0].type, 'fact');
  assert.equal(snapshot.memories[0].semantic_key, 'key-1');
  assert.equal(snapshot.memories[0].text, 'SQLite memory one');
  assert.equal(snapshot.audit.length, 1);
  assert.equal(snapshot.audit[0].tenant_id, TENANT);
  assert.equal(snapshot.audit[0].scope, 'personal');
  assert.equal(snapshot.audit[0].operation_id, 'operation-1');
  assert.equal(JSON.parse(snapshot.audit[0].payload).action, 'memory.created');
  assert.deepEqual(snapshot.counts, {
    executions: 1, events: 0, workflows: 0, approvals: 0, checkpoints: 0
  });
  assert.equal(fs.existsSync(target.databaseFile + '-wal'), false);
  assert.equal(fs.existsSync(target.databaseFile + '-shm'), false);
  assert.equal(fs.statSync(target.databaseFile).mode & 0o7777, 0o600);

  const receipt = JSON.parse(fs.readFileSync(result.receiptPath, 'utf8'));
  assert.equal(receipt.state, 'COMMITTED');
  assert.doesNotThrow(() => validateJournal(receipt, sqliteRestoreContext(target)));
  assert.equal(receipt.targets.find(item => item.key === 'memory').path, target.databaseFile);
  assert.equal(receipt.targets.find(item => item.key === 'audit').path, target.databaseFile);

  const reopened = new SqlitePersistence({ filePath: target.databaseFile });
  try {
    assert.equal(reopened.memory.findAll(TENANT, 'personal').length, 2);
    assert.equal(reopened.memoryAudit.findByMemoryId('memory-1', TENANT, 'personal').length, 1);
  } finally {
    reopened.close();
  }
  assert.equal(fs.existsSync(target.databaseFile + '-wal'), false);
  assert.equal(fs.existsSync(target.databaseFile + '-shm'), false);
});

test('SQLite restore rolls back applied memory rows when a later payload fails to apply', t => {
  if (process.platform !== 'linux') return t.skip('restore v1 supports native Linux only');
  const source = createSourceFixture(t);
  const validArchive = exportSqliteArchive(source).destination;
  const duplicateAuditArchive = path.join(source.outputDirectory, 'duplicate-audit.orient');
  rewriteArchiveWithDuplicateAudit(validArchive, duplicateAuditArchive);
  const target = createTargetFixture(t, 'rollback');
  assert.throws(() => restoreArchive({
    ...sqliteRestoreContext(target),
    archivePath: duplicateAuditArchive,
    password: target.password
  }), error => error.code === 'BACKUP_RESTORE_ROLLED_BACK' &&
    error.cause && error.cause.code === 'BACKUP_RESTORE_APPLY_VERIFY_FAILED');
  const snapshot = readSqliteSnapshot(target.databaseFile);
  assert.equal(snapshot.memories.length, 0);
  assert.equal(snapshot.audit.length, 0);
  assert.equal(fs.existsSync(target.profilePath), false);
  assert.equal(fs.existsSync(target.chatPath), false);
  assert.equal(fs.existsSync(path.join(target.agentDataDirectory, 'restore-journal.json')), false);
  assert.deepEqual(fs.readFileSync(target.identityPath), target.identityBytes);
  const receipts = listRestoreReceipts(target.agentDataDirectory);
  assert.equal(receipts.length, 1);
  const receipt = JSON.parse(fs.readFileSync(receipts[0], 'utf8'));
  assert.equal(receipt.state, 'ROLLED_BACK');
  assert.doesNotThrow(() => validateJournal(receipt, sqliteRestoreContext(target)));
});

test('SQLite startup recovery restores applied table rows to before-images before adapter creation', t => {
  if (process.platform !== 'linux') return t.skip('restore v1 supports native Linux only');
  const source = createSourceFixture(t);
  source.archivePath = exportSqliteArchive(source).destination;
  const target = createTargetFixture(t, 'recovery');
  const restoreId = '9d9db5c2-b5c9-4e0e-a88d-5d2a4f4a4c01';
  const parsed = parseArchive(source.archivePath, TENANT);
  const memoryPayload = JSON.parse(parsed.payloads.get('memories.json').toString('utf8'));
  const seeder = new SqlitePersistence({ filePath: target.databaseFile });
  try {
    for (const record of memoryPayload) seeder.memory.insert(record);
  } finally {
    seeder.close();
  }
  const stageDir = path.join(target.agentDataDirectory, '.orient-restore', restoreId);
  fs.mkdirSync(stageDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(stageDir, 0o700);
  for (const [name, sourceId] of [
    ['memories.json', 'memory.personal.v1', 'memory'],
    ['memory-audit.json', 'memory.audit.personal.v1', 'audit'],
    ['owner-work-profile.json', 'owner.work-profile.v1', 'profile'],
    ['owner-chat-conversation.json', 'owner.chat-conversation.v1', 'chat']
  ]) {
    writePrivate(path.join(stageDir, 'payload.' + sourceId + '.' + restoreId + '.tmp'),
      parsed.payloads.get(name));
  }
  writePrivate(path.join(stageDir, 'before.memory.' + restoreId + '.tmp'), '[]\n');
  writePrivate(path.join(stageDir, 'before.audit.' + restoreId + '.tmp'), '[]\n');
  const context = {
    repoRoot: target.repoRoot, ownerDataRoot: target.ownerDataRoot, dataFile: target.dataFile,
    agentDataDirectory: target.agentDataDirectory, tenantId: TENANT
  };
  const journalWithoutChecksum = {
    version: 2, restoreId,
    state: 'APPLYING', sequence: 3, createdAt: '2026-11-29T10:00:00.000Z',
    archiveSha256: parsed.archiveSha256, tenantId: TENANT,
    targets: [
      { key: 'memory', path: target.databaseFile, existed: true,
        beforeFile: 'before.memory.' + restoreId + '.tmp',
        beforeSize: 3, beforeSha256: crypto.createHash('sha256').update('[]\n').digest('hex'),
        payloadFile: 'payload.memory.personal.v1.' + restoreId + '.tmp',
        payloadSize: parsed.manifest.entries.find(e => e.name === 'memories.json').size,
        payloadSha256: parsed.manifest.entries.find(e => e.name === 'memories.json').sha256 },
      { key: 'audit', path: target.databaseFile, existed: true,
        beforeFile: 'before.audit.' + restoreId + '.tmp',
        beforeSize: 3, beforeSha256: crypto.createHash('sha256').update('[]\n').digest('hex'),
        payloadFile: 'payload.memory.audit.personal.v1.' + restoreId + '.tmp',
        payloadSize: parsed.manifest.entries.find(e => e.name === 'memory-audit.json').size,
        payloadSha256: parsed.manifest.entries.find(e => e.name === 'memory-audit.json').sha256 },
      { key: 'profile', path: target.profilePath, existed: false,
        beforeFile: null, beforeSize: null, beforeSha256: null,
        payloadFile: 'payload.owner.work-profile.v1.' + restoreId + '.tmp',
        payloadSize: parsed.manifest.entries.find(e => e.name === 'owner-work-profile.json').size,
        payloadSha256: parsed.manifest.entries.find(e => e.name === 'owner-work-profile.json').sha256 },
      { key: 'chat', path: target.chatPath, existed: false,
        beforeFile: null, beforeSize: null, beforeSha256: null,
        payloadFile: 'payload.owner.chat-conversation.v1.' + restoreId + '.tmp',
        payloadSize: parsed.manifest.entries.find(e => e.name === 'owner-chat-conversation.json').size,
        payloadSha256: parsed.manifest.entries.find(e => e.name === 'owner-chat-conversation.json').sha256 }
    ],
    progress: [
      { key: 'memory', status: 'APPLIED', startedSequence: 1, appliedSequence: 2 },
      { key: 'audit', status: 'STARTED', startedSequence: 3, appliedSequence: null },
      { key: 'profile', status: 'PENDING', startedSequence: null, appliedSequence: null },
      { key: 'chat', status: 'PENDING', startedSequence: null, appliedSequence: null }
    ]
  };
  const checksum = crypto.createHash('sha256').update(canonicalJson(journalWithoutChecksum)).digest('hex');
  const journal = { ...journalWithoutChecksum, checksum };
  writePrivate(path.join(target.agentDataDirectory, 'restore-journal.json'),
    Buffer.from(canonicalJson(journal), 'utf8'));
  assert.equal(readSqliteSnapshot(target.databaseFile).memories.length, 2);

  const result = runStartupRecoveryGate({
    repoRoot: target.repoRoot,
    ownerDataRoot: target.ownerDataRoot,
    config: {
      persistenceMode: 'sqlite',
      defaultTenantId: TENANT,
      dataFile: target.dataFile,
      agentDataDirectory: target.agentDataDirectory
    },
    persistenceMode: 'sqlite'
  });
  assert.equal(result.recovered, true);
  assert.equal(result.journal, 'restore-journal.json');
  const snapshot = readSqliteSnapshot(target.databaseFile);
  assert.equal(snapshot.memories.length, 0);
  assert.equal(snapshot.audit.length, 0);
  assert.equal(fs.existsSync(target.profilePath), false);
  assert.equal(fs.existsSync(target.chatPath), false);
  assert.equal(fs.existsSync(path.join(target.agentDataDirectory, 'restore-journal.json')), false);
  assert.equal(fs.existsSync(target.databaseFile + '-wal'), false);
  assert.equal(fs.existsSync(target.databaseFile + '-shm'), false);
  const receipts = listRestoreReceipts(target.agentDataDirectory);
  assert.equal(receipts.length, 1);
  const receipt = JSON.parse(fs.readFileSync(receipts[0], 'utf8'));
  assert.equal(receipt.state, 'ROLLED_BACK');
  assert.doesNotThrow(() => validateJournal(receipt, {
    ...context, storageEngine: 'sqlite', databaseFile: target.databaseFile
  }));
  assert.doesNotThrow(() => runStartupRecoveryGate({
    repoRoot: target.repoRoot,
    ownerDataRoot: target.ownerDataRoot,
    config: {
      persistenceMode: 'sqlite', defaultTenantId: TENANT,
      dataFile: target.dataFile, agentDataDirectory: target.agentDataDirectory
    },
    persistenceMode: 'sqlite'
  }));
});

test('SQLite restore rejects an unexpected JSON memory journal before applying data', t => {
  if (process.platform !== 'linux') return t.skip('restore v1 supports native Linux only');
  const source = createSourceFixture(t);
  source.archivePath = exportSqliteArchive(source).destination;
  const target = createTargetFixture(t, 'json-memory-journal');
  writePrivate(path.join(target.agentDataDirectory, 'memory-transaction-journal.json'),
    '{"version":1,"id":"unexpected","phase":"prepared","snapshots":[]}');
  assert.throws(() => restoreArchive({
    ...sqliteRestoreContext(target),
    archivePath: source.archivePath,
    password: target.password
  }), { code: 'BACKUP_RECOVERY_JOURNALS_CONFLICT' });
  assert.equal(readSqliteSnapshot(target.databaseFile).memories.length, 0);
  assert.equal(fs.existsSync(target.profilePath), false);
});

test('restore and export services reject unsupported storage engines explicitly', t => {
  if (process.platform !== 'linux') return t.skip('v1 backup supports native Linux only');
  const source = createSourceFixture(t);
  assert.throws(() => makeArchive({
    repoRoot: source.repoRoot, ownerDataRoot: source.ownerDataRoot, tenantId: TENANT,
    appVersion: 'test', destination: path.join(source.outputDirectory, 'postgres.orient'),
    storageEngine: 'postgres', databaseFile: source.databaseFile
  }), { code: 'BACKUP_STORAGE_ENGINE_UNSUPPORTED' });
  const target = createTargetFixture(t, 'engine');
  source.archivePath = exportSqliteArchive(source).destination;
  assert.throws(() => restoreArchive({
    repoRoot: target.repoRoot, ownerDataRoot: target.ownerDataRoot,
    dataFile: target.dataFile, agentDataDirectory: target.agentDataDirectory,
    tenantId: TENANT, archivePath: source.archivePath, password: target.password,
    storageEngine: 'postgres', databaseFile: target.databaseFile
  }), { code: 'BACKUP_STORAGE_ENGINE_UNSUPPORTED' });
});

test('SQLite owner export/restore excludes separate conversation DB and leaves target history intact', t=>{
  if(process.platform!=='linux')return t.skip('native Linux conversation storage');
  const {seedConversation,assertNoCanary}=require('../../../helpers/conversation-backup-fixture');
  const source=createSourceFixture(t),target=createTargetFixture(t,'chat-exclusion');
  const sourceChat=seedConversation(source.repoRoot,'sqlite',TENANT);
  const targetChat=seedConversation(target.repoRoot,'sqlite',TENANT);
  const beforeSource=sourceChat.snapshot(),beforeTarget=targetChat.snapshot();
  const archive=exportSqliteArchive(source,'conversation-excluded.orient').destination;
  assert.equal(parseArchive(archive,TENANT).payloads.size,4);
  const res=restoreArchive({...sqliteRestoreContext(target),archivePath:archive,password:target.password});
  assert.equal(res.ok,true);
  assert.equal(res.restoredTargets,4);
  assert.deepEqual(sourceChat.snapshot(),beforeSource);
  assert.deepEqual(targetChat.snapshot(),beforeTarget);
  const canaries=[sourceChat.input,sourceChat.answer,targetChat.input,targetChat.answer];
  assertNoCanary(assert,source.root,canaries,[sourceChat.root,sourceChat.legacyRoot]);
  assertNoCanary(assert,target.root,canaries,[targetChat.root,targetChat.legacyRoot]);
  const logFile=path.resolve(__dirname,'../../../../orient.log');
  if(fs.existsSync(logFile)){
    const log=fs.readFileSync(logFile);
    for(const canary of canaries)assert.ok(!log.includes(canary));
  }
  // Explicitly selecting the conversation DB as the old runtime backup source
  // must be refused; it must not be treated as a memory/audit backup.
  assert.throws(()=>makeArchive({repoRoot:source.repoRoot,ownerDataRoot:source.ownerDataRoot,tenantId:TENANT,
    appVersion:'test',destination:path.join(source.outputDirectory,'wrong-source.orient'),
    storageEngine:'sqlite',databaseFile:path.join(sourceChat.root,'conversations.sqlite')}));
  assert.equal(fs.existsSync(path.join(source.outputDirectory,'wrong-source.orient')),false);
  assert.deepEqual(sourceChat.snapshot(),beforeSource);
});

test('SQLite owner export and restore exclude actual v3 conversation database and sidecars',t=>{
  if(process.platform!=='linux')return t.skip('native Linux conversation storage');
  const {seedConversationV3,assertNoCanary}=require('../../../helpers/conversation-backup-fixture');
  const source=createSourceFixture(t),target=createTargetFixture(t,'v3-chat-exclusion');
  const sourceChat=seedConversationV3(source.repoRoot,'sqlite',TENANT);
  const targetChat=seedConversationV3(target.repoRoot,'sqlite',TENANT);
  for(const chat of [sourceChat,targetChat])for(const suffix of ['-wal','-shm','-journal']){
    fs.writeFileSync(path.join(chat.root,'conversations.sqlite'+suffix),chat.input,{mode:0o600,flag:'wx'});
  }
  const beforeSource=sourceChat.snapshot(),beforeTarget=targetChat.snapshot();
  const archive=exportSqliteArchive(source,'v3-conversation-excluded.orient').destination;
  assert.equal(parseArchive(archive,TENANT).payloads.size,4);
  const res=restoreArchive({...sqliteRestoreContext(target),archivePath:archive,password:target.password});
  assert.equal(res.ok,true);assert.deepEqual(sourceChat.snapshot(),beforeSource);assert.deepEqual(targetChat.snapshot(),beforeTarget);
  const canaries=[sourceChat.input,targetChat.input];
  assertNoCanary(assert,source.root,canaries,[sourceChat.root]);
  assertNoCanary(assert,target.root,canaries,[targetChat.root]);
  assert.throws(()=>makeArchive({repoRoot:source.repoRoot,ownerDataRoot:source.ownerDataRoot,tenantId:TENANT,
    appVersion:'test',destination:path.join(source.outputDirectory,'wrong-v3-source.orient'),
    storageEngine:'sqlite',databaseFile:path.join(sourceChat.root,'conversations.sqlite')}));
});

// Opening a database can checkpoint a pending WAL. Compare the complete fixture
// tree as files, including the staging directory and any sidecars.
function sqliteFixtureSnapshot(target) {
  return fs
    .readdirSync(target.repoRoot, { recursive: true, withFileTypes: true })
    .map((entry) => {
      const file = path.join(entry.parentPath, entry.name);
      const digest = entry.isFile()
        ? crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
        : null;
      return [path.relative(target.repoRoot, file), digest];
    })
    .sort(([a], [b]) => a.localeCompare(b));
}

test('SQLite restore rejects damaged archive and individual payload checksums before touching the target', (t) => {
  if (process.platform !== 'linux') return t.skip('restore v1 supports native Linux only');
  const source = createSourceFixture(t);
  const archive = exportSqliteArchive(source).destination;
  const target = createTargetFixture(t, 'checksum');
  const before = sqliteFixtureSnapshot(target);
  const check = (bytes, code) => {
    const archivePath = path.join(source.outputDirectory, 'damaged.orient');
    writePrivate(archivePath, bytes);
    assert.throws(
      () => restoreArchive({ ...sqliteRestoreContext(target), archivePath, password: target.password }),
      { code }
    );
    assert.deepEqual(sqliteFixtureSnapshot(target), before);
  };
  const damaged = fs.readFileSync(archive);
  damaged[damaged.length - 1] ^= 1;
  check(damaged, 'BACKUP_ARCHIVE_CHECKSUM_MISMATCH');
  for (const { name } of decodeArchive(archive).manifest.entries) {
    const copy = decodeArchive(archive);
    copy.payloads.get(name)[0] ^= 1;
    // Keep the archive checksum valid to exercise each manifest entry.
    check(encodeArchive(copy), 'BACKUP_PAYLOAD_CHECKSUM_MISMATCH');
  }
});

// Child runs the real restore or startup gate on a fresh disposable target.
// It must hit the named transition. A clean exit or a timeout fails the test.
function interruptSqliteRestore() {
  const fs = require('node:fs');
  const { phase, operation, options } = JSON.parse(fs.readFileSync(0, 'utf8'));
  const backup = require('./src/infrastructure/backup/data-restore-service');
  const startup = require('./src/infrastructure/backup/startup-recovery-gate');

  const path = require('node:path');
  const store = require('./src/infrastructure/backup/sqlite-backup-store');
  const { DatabaseSync } = require('node:sqlite');
  function reached(step) {
    if (step !== phase) return;
    fs.writeSync(1, step);
    process.kill(process.pid, 'SIGKILL');
  }

  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    rename(from, to);
    const name = path.basename(to);
    if (name === 'restore-journal.json') {
      const journal = JSON.parse(fs.readFileSync(to, 'utf8'));
      const changed = journal.progress.filter((item) => item.status !== 'PENDING').at(-1);
      reached(journal.state === 'APPLYING' && changed ? changed.key + '-' + changed.status : journal.state);
    }
    if (name === 'owner-work-profile.json') reached('write-profile');
    if (name === 'owner-chat-conversation.json') reached('write-chat');
    if (name === 'final-journal.json') reached('receipt');
  };
  const unlink = fs.unlinkSync;
  fs.unlinkSync = (file) => {
    unlink(file);
    if (path.basename(file) === 'owner-chat-conversation.json') reached('remove-chat');
  };
  let table;
  const write = store.writeSqliteTargetState;
  store.writeSqliteTargetState = (input) => {
    table = input.key;
    write(input);
    reached('write-' + table);
    table = undefined;
  };
  const exec = DatabaseSync.prototype.exec;
  DatabaseSync.prototype.exec = function (sql) {
    const commit = table && /^\s*COMMIT\b/i.test(sql);
    if (commit) reached('before-commit-' + table);
    const result = exec.call(this, sql);
    if (commit) reached('after-commit-' + table);
    return result;
  };

  if (operation === 'restore') backup.restoreArchive(options);
  else startup.runStartupRecoveryGate(options);
}

function restoreGateOptions(target) {
  return {
    repoRoot: target.repoRoot,
    ownerDataRoot: target.ownerDataRoot,
    persistenceMode: 'sqlite',
    config: {
      persistenceMode: 'sqlite',
      defaultTenantId: TENANT,
      dataFile: target.dataFile,
      agentDataDirectory: target.agentDataDirectory,
      databaseFile: target.databaseFile
    }
  };
}

function crashAt(target, archivePath, phase, operation = 'restore') {
  const options =
    operation === 'restore'
      ? { ...sqliteRestoreContext(target), archivePath, password: target.password }
      : restoreGateOptions(target);
  const child = require('node:child_process').spawnSync(
    process.execPath,
    ['-e', '(' + interruptSqliteRestore.toString() + ')()'],
    {
      cwd: path.resolve(__dirname, '../../../..'),
      input: JSON.stringify({ phase, operation, options }),
      encoding: 'utf8',
      timeout: 10000
    }
  );
  assert.ifError(child.error);
  assert.equal(child.signal, 'SIGKILL', operation + ' did not stop at ' + phase + ': ' + child.stderr);
  assert.equal(child.stdout, phase);
}

test('SQLite restore SIGKILL at journal, table, owner file and receipt boundaries converges on restart', (t) => {
  if (process.platform !== 'linux') return t.skip('restore v1 supports native Linux only');
  const source = createSourceFixture(t);
  const archive = exportSqliteArchive(source).destination;
  const { memories, audit } = readSqliteSnapshot(source.databaseFile);
  const profile = Buffer.from(JSON.stringify(DEFAULT_PROFILE) + '\n');
  const apply = [
    'VALIDATING',
    'STAGING',
    'PREPARED',
    'APPLYING',
    ...['memory', 'audit', 'profile', 'chat'].flatMap((key) => [
      key + '-STARTED',
      'write-' + key,
      key + '-APPLIED'
    ]),
    'COMMITTED',
    'receipt'
  ];
  const rollback = [
    'ROLLING_BACK',
    'remove-chat',
    'write-profile',
    'write-audit',
    'write-memory',
    'ROLLED_BACK',
    'receipt'
  ];
  for (const operation of ['restore', 'recovery']) {
    for (const phase of operation === 'restore' ? apply : rollback) {
      const target = createTargetFixture(t, phase);
      writePrivate(target.profilePath, profile);
      const seeder = new SqlitePersistence({ filePath: target.databaseFile });
      try {
        seeder.executions.insert({
          executionId: 'keep',
          status: 'completed',
          metadata: { tenantId: TENANT }
        });
      } finally {
        seeder.close();
      }
      const before = readSqliteSnapshot(target.databaseFile);
      const committed = operation === 'restore' && ['COMMITTED', 'receipt'].includes(phase);
      if (operation === 'recovery') crashAt(target, archive, 'chat-APPLIED');
      crashAt(target, archive, phase, operation);
      const options = restoreGateOptions(target);
      assert.equal(runStartupRecoveryGate(options).recovered, phase !== 'receipt', phase);
      const receipts = listRestoreReceipts(target.agentDataDirectory);
      assert.equal(receipts.length, 1, phase);
      const bytes = fs.readFileSync(receipts[0]);
      const receipt = JSON.parse(bytes);
      assert.equal(receipt.state, committed ? 'COMMITTED' : 'ROLLED_BACK', phase);
      validateJournal(receipt, sqliteRestoreContext(target));
      assert.equal(runStartupRecoveryGate(options).recovered, false, phase);
      assert.deepEqual(listRestoreReceipts(target.agentDataDirectory), receipts);
      assert.deepEqual(fs.readFileSync(receipts[0]), bytes);
      assert.deepEqual(
        readSqliteSnapshot(target.databaseFile),
        committed ? { ...before, memories, audit } : before,
        phase
      );
      assert.deepEqual(fs.readFileSync(target.profilePath), committed ? source.profileBytes : profile);
      if (committed) assert.deepEqual(fs.readFileSync(target.chatPath), source.chatBytes);
      else assert.equal(fs.existsSync(target.chatPath), false);
      assert.deepEqual(fs.readFileSync(target.identityPath), target.identityBytes);
      assert.equal(fs.existsSync(path.join(target.agentDataDirectory, 'restore-journal.json')), false);
      for (const suffix of ['-wal', '-shm', '-journal'])
        assert.equal(fs.existsSync(target.databaseFile + suffix), false);
    }
  }
});

test('SQLite restore SIGKILL around COMMIT preserves unresolved sidecars and blocks startup repeatedly', (t) => {
  if (process.platform !== 'linux') return t.skip('restore v1 supports native Linux only');
  const source = createSourceFixture(t);
  const archive = exportSqliteArchive(source).destination;
  for (const operation of ['restore', 'recovery']) {
    for (const table of ['memory', 'audit']) {
      for (const point of ['before', 'after']) {
        const phase = point + '-commit-' + table;
        const target = createTargetFixture(t, phase);
        if (operation === 'recovery') crashAt(target, archive, 'chat-APPLIED');
        crashAt(target, archive, phase, operation);
        const active = path.join(target.agentDataDirectory, 'restore-journal.json');
        const journal = JSON.parse(fs.readFileSync(active));
        const applying = operation === 'restore';
        assert.equal(journal.state, applying ? 'APPLYING' : 'ROLLING_BACK');
        assert.equal(
          journal.progress.find((entry) => entry.key === table).status,
          applying ? 'STARTED' : 'APPLIED'
        );
        for (const suffix of ['-wal', '-shm']) assert.ok(fs.existsSync(target.databaseFile + suffix));
        const pending = sqliteFixtureSnapshot(target);
        for (let round = 0; round < 2; round++) {
          assert.throws(() => runStartupRecoveryGate(restoreGateOptions(target)), {
            code: 'BACKUP_SQLITE_WAL_UNRESOLVED'
          });
          assert.deepEqual(sqliteFixtureSnapshot(target), pending, phase);
          assert.deepEqual(listRestoreReceipts(target.agentDataDirectory), []);
          assert.equal(fs.existsSync(target.profilePath), false);
          assert.equal(fs.existsSync(target.chatPath), false);
        }
      }
    }
  }
});
