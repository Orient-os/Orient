'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { TextDecoder } = require('node:util');
const { assertRestorePlatformSupported } = require('./restore-platform-guard');
const {
  MAGIC, MAX_ENTRY_BYTES, MAX_TOTAL_BYTES, MAX_MANIFEST_BYTES, MAX_ENTRIES,
  readRegularFile, validateOwnedRecords, assertDataRootLayout
} = require('./data-export-service');

// node:sqlite emits an ExperimentalWarning; load it only for SQLite operations.
function sqliteStore() {
  return require('./sqlite-backup-store');
}

const SOURCE_BY_NAME = Object.freeze({
  'memories.json': { sourceId: 'memory.personal.v1', kind: 'memory', targetKey: 'memory' },
  'memory-audit.json': { sourceId: 'memory.audit.personal.v1', kind: 'audit', targetKey: 'audit' },
  'owner-work-profile.json': { sourceId: 'owner.work-profile.v1', kind: 'profile', targetKey: 'profile' },
  'owner-chat-conversation.json': { sourceId: 'owner.chat-conversation.v1', kind: 'chat', targetKey: 'chat' }
});
const TARGET_ORDER = ['memory', 'audit', 'profile', 'chat'];
const DEFAULT_PROFILE = Object.freeze({
  version: 1, mode: 'standard', workingPreferences: '', updatedAt: null
});
const DEFAULT_CHAT = Object.freeze({ version: 1, messages: [] });
const STATES = new Set([
  'VALIDATING', 'STAGING', 'PREPARED', 'APPLYING', 'COMMITTED',
  'ROLLING_BACK', 'ROLLED_BACK'
]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_JOURNAL_BYTES = 1024 * 1024;
const MAX_OWNER_STATE_BYTES = 2 * 1024 * 1024;

function fail(code, message, cause) {
  const error = new Error(message);
  error.code = code;
  if (cause) error.cause = cause;
  throw error;
}

function decodeUtf8Strict(bytes, code, label) {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    fail(code, label + ' is not valid UTF-8');
  }
}

function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest();
}

function canonicalValue(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) fail('BACKUP_RESTORE_JOURNAL_INVALID', 'Journal numbers must be safe integers');
    return value;
  }
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (!value || typeof value !== 'object') fail('BACKUP_RESTORE_JOURNAL_INVALID', 'Journal contains an unsupported value');
  const output = Object.create(null);
  for (const key of Object.keys(value).sort()) output[key] = canonicalValue(value[key]);
  return output;
}

function canonicalStringify(value) {
  return JSON.stringify(canonicalValue(value));
}

function withChecksum(journal) {
  const unsigned = { ...journal };
  delete unsigned.checksum;
  return { ...unsigned, checksum: sha256(Buffer.from(canonicalStringify(unsigned), 'utf8')).toString('hex') };
}

function verifyJournalChecksum(journal) {
  if (!journal || typeof journal !== 'object' || Array.isArray(journal) ||
      typeof journal.checksum !== 'string' || !/^[a-f0-9]{64}$/.test(journal.checksum)) return false;
  const expected = withChecksum(journal).checksum;
  return crypto.timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(journal.checksum, 'hex'));
}

function assertNoSymlinkPath(target) {
  const resolved = path.resolve(target);
  const parsed = path.parse(resolved);
  let current = parsed.root;
  for (const segment of resolved.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    try {
      if (fs.lstatSync(current).isSymbolicLink()) {
        fail('BACKUP_RESTORE_PATH_UNSAFE', 'Restore paths must not contain symbolic links');
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      break;
    }
  }
}

function syncDirectory(directory) {
  const descriptor = fs.openSync(directory, 'r');
  try { fs.fsyncSync(descriptor); } finally { fs.closeSync(descriptor); }
}

function ensurePrivateDirectory(directory, expectedDevice) {
  assertNoSymlinkPath(directory);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() ||
      (typeof process.getuid === 'function' && stat.uid !== process.getuid()) ||
      (expectedDevice !== undefined && stat.dev !== expectedDevice)) {
    fail('BACKUP_RESTORE_PATH_UNSAFE', 'Restore staging directory ownership, type, or filesystem is unsafe');
  }
  if (process.platform !== 'win32' && (stat.mode & 0o7777) !== 0o700) {
    fs.chmodSync(directory, 0o700);
    if ((fs.lstatSync(directory).mode & 0o7777) !== 0o700) {
      fail('BACKUP_RESTORE_PATH_UNSAFE', 'Restore staging directory permissions could not be secured');
    }
  }
  return fs.lstatSync(directory);
}

function writeExclusive(filePath, bytes) {
  assertNoSymlinkPath(path.dirname(filePath));
  let descriptor;
  let createdStat;
  let failure;
  try {
    descriptor = fs.openSync(filePath, 'wx', 0o600);
    createdStat = fs.fstatSync(descriptor);
    fs.fchmodSync(descriptor, 0o600);
    fs.writeFileSync(descriptor, bytes);
    fs.fsyncSync(descriptor);
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile() || stat.nlink !== 1 ||
        (typeof process.getuid === 'function' && stat.uid !== process.getuid()) ||
        (process.platform !== 'win32' && (stat.mode & 0o7777) !== 0o600)) {
      fail('BACKUP_RESTORE_STAGE_UNSAFE', 'A staged restore file failed ownership or permission verification');
    }
  } catch (error) {
    failure = error;
  } finally {
    if (descriptor !== undefined) {
      try { fs.closeSync(descriptor); } catch (error) { if (!failure) failure = error; }
    }
  }
  if (failure) {
    if (createdStat) {
      try {
        const current = fs.lstatSync(filePath);
        if (current.dev === createdStat.dev && current.ino === createdStat.ino) {
          fs.unlinkSync(filePath);
          syncDirectory(path.dirname(filePath));
        }
      } catch (error) {
        if (error.code !== 'ENOENT') {
          const cleanup = new Error('A failed staged file could not be safely removed');
          cleanup.code = 'BACKUP_RESTORE_STAGE_CLEANUP_FAILED';
          cleanup.cause = error;
          cleanup.originalError = failure;
          throw cleanup;
        }
      }
    }
    throw failure;
  }
  syncDirectory(path.dirname(filePath));
}
function readStageFile(filePath, expectedSize, expectedHash) {
  const bytes = readRegularFile(filePath, MAX_ENTRY_BYTES);
  if (bytes.length !== expectedSize || sha256(bytes).toString('hex') !== expectedHash) {
    fail('BACKUP_RESTORE_STAGE_CORRUPT', 'A staged restore file failed size or checksum verification');
  }
  return bytes;
}

function parseArchive(archivePath, tenantId) {
  if (typeof tenantId !== 'string' || !tenantId.trim()) {
    fail('BACKUP_SCOPE_INVALID', 'A configured default tenant is required');
  }
  const bytes = readRegularFile(path.resolve(archivePath), MAX_TOTAL_BYTES + MAX_MANIFEST_BYTES + 4096);
  const magicLength = MAGIC.length;
  if (bytes.length < magicLength + 4 + 32 || !bytes.subarray(0, magicLength).equals(MAGIC)) {
    fail('BACKUP_ARCHIVE_INVALID', 'The archive header is invalid');
  }
  const manifestLength = bytes.readUInt32BE(magicLength);
  if (manifestLength < 2 || manifestLength > MAX_MANIFEST_BYTES) {
    fail('BACKUP_MANIFEST_INVALID', 'The archive manifest length is invalid');
  }
  const manifestStart = magicLength + 4;
  const payloadStart = manifestStart + manifestLength;
  if (payloadStart > bytes.length - 32) {
    fail('BACKUP_ARCHIVE_INVALID', 'The archive is truncated before its payload');
  }
  const body = bytes.subarray(0, bytes.length - 32);
  const suppliedDigest = bytes.subarray(bytes.length - 32);
  if (!crypto.timingSafeEqual(sha256(body), suppliedDigest)) {
    fail('BACKUP_ARCHIVE_CHECKSUM_MISMATCH', 'The archive checksum does not match');
  }

  let manifest;
  try { manifest = JSON.parse(decodeUtf8Strict(bytes.subarray(manifestStart, payloadStart), 'BACKUP_MANIFEST_INVALID', 'Archive manifest')); }
  catch { fail('BACKUP_MANIFEST_INVALID', 'The archive manifest is not valid JSON'); }
  const manifestKeys = new Set(['format', 'formatVersion', 'appVersion', 'scopeId', 'scope', 'createdAt', 'entries']);
  if (!manifest || Object.keys(manifest).some(key => !manifestKeys.has(key)) ||
      manifest.format !== 'ORIENT-USER-EXPORT' || manifest.formatVersion !== 1 ||
      typeof manifest.appVersion !== 'string' || typeof manifest.createdAt !== 'string' ||
      !Number.isFinite(Date.parse(manifest.createdAt)) ||
      manifest.scope !== 'personal' || manifest.scopeId !== tenantId ||
      !Array.isArray(manifest.entries) || manifest.entries.length !== 4 ||
      manifest.entries.length > MAX_ENTRIES) {
    fail('BACKUP_MANIFEST_INVALID', 'The archive manifest is not a supported personal-data export for this tenant');
  }

  const seen = new Set();
  const payloads = new Map();
  let offset = payloadStart;
  let total = 0;
  for (const entry of manifest.entries) {
    const expected = SOURCE_BY_NAME[entry?.name];
    const entryKeys = new Set(['sourceId', 'name', 'schemaVersion', 'size', 'sha256']);
    if (!expected || Object.keys(entry).some(key => !entryKeys.has(key)) ||
        seen.has(entry.name) || entry.sourceId !== expected.sourceId ||
        entry.schemaVersion !== 1 || !Number.isSafeInteger(entry.size) ||
        entry.size < 0 || entry.size > MAX_ENTRY_BYTES ||
        typeof entry.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(entry.sha256)) {
      fail('BACKUP_MANIFEST_INVALID', 'The archive contains an unknown, duplicate, or invalid payload declaration');
    }
    seen.add(entry.name);
    total += entry.size;
    if (total > MAX_TOTAL_BYTES || offset + entry.size > bytes.length - 32) {
      fail('BACKUP_ARCHIVE_INVALID', 'The archive payload lengths exceed the supported bounds');
    }
    const payload = Buffer.from(bytes.subarray(offset, offset + entry.size));
    if (sha256(payload).toString('hex') !== entry.sha256) {
      fail('BACKUP_PAYLOAD_CHECKSUM_MISMATCH', entry.name + ' payload checksum does not match');
    }
    payloads.set(entry.name, payload);
    offset += entry.size;
  }
  if (offset !== bytes.length - 32 || seen.size !== 4) {
    fail('BACKUP_ARCHIVE_INVALID', 'The archive has missing payloads or unexpected trailing data');
  }

  const memories = parseArray(payloads.get('memories.json'), 'memories.json');
  const audit = parseArray(payloads.get('memory-audit.json'), 'memory-audit.json');
  validateOwnedRecords(memories, tenantId, 'memories.json');
  validateOwnedRecords(audit, tenantId, 'memory-audit.json');
  validateProfile(payloads.get('owner-work-profile.json'));
  validateChat(payloads.get('owner-chat-conversation.json'));
  return { manifest, payloads, archiveSha256: suppliedDigest.toString('hex') };
}

function parseArray(bytes, name) {
  let value;
  try { value = JSON.parse(decodeUtf8Strict(bytes, 'BACKUP_SOURCE_INVALID', name)); }
  catch (error) { if (error.code === 'BACKUP_SOURCE_INVALID') throw error; fail('BACKUP_SOURCE_INVALID', name + ' is not valid JSON'); }
  if (!Array.isArray(value)) fail('BACKUP_SOURCE_INVALID', name + ' must contain a JSON array');
  return value;
}

function parseObject(bytes, name) {
  let value;
  try { value = JSON.parse(decodeUtf8Strict(bytes, 'BACKUP_SOURCE_INVALID', name)); }
  catch (error) { if (error.code === 'BACKUP_SOURCE_INVALID') throw error; fail('BACKUP_SOURCE_INVALID', name + ' is not valid JSON'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    fail('BACKUP_SOURCE_INVALID', name + ' must contain a JSON object');
  }
  return value;
}

function validateProfile(bytes) {
  const value = parseObject(bytes, 'owner-work-profile.json');
  const allowedKeys = new Set(['version', 'mode', 'workingPreferences', 'updatedAt']);
  if (Object.keys(value).some(key => !allowedKeys.has(key)) || value.version !== 1 ||
      (value.mode !== undefined && !['standard', 'read-only-audit', 'plan-only'].includes(value.mode)) ||
      (value.workingPreferences !== undefined && (typeof value.workingPreferences !== 'string' ||
        value.workingPreferences.length > 4000 ||
        /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(value.workingPreferences))) ||
      (value.updatedAt !== undefined && value.updatedAt !== null &&
        (typeof value.updatedAt !== 'string' || !Number.isFinite(Date.parse(value.updatedAt))))) {
    fail('BACKUP_SOURCE_INVALID', 'owner-work-profile.json has an unsupported schema');
  }
}

function validateChat(bytes) {
  const value = parseObject(bytes, 'owner-chat-conversation.json');
  if (Object.keys(value).some(key => !['version', 'messages'].includes(key)) || value.version !== 1 || !Array.isArray(value.messages) || value.messages.length > 500) {
    fail('BACKUP_SOURCE_INVALID', 'owner-chat-conversation.json has an unsupported schema');
  }
  const ids = new Set();
  for (const [index, item] of value.messages.entries()) {
    if (!item || typeof item !== 'object' || Array.isArray(item) ||
        Object.keys(item).some(key => !['id', 'role', 'content', 'createdAt', 'taskId'].includes(key)) ||
        !['user', 'assistant'].includes(item.role) ||
        typeof item.content !== 'string' || !item.content.trim() || item.content.length > 20000 ||
        /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(item.content) ||
        typeof item.id !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(item.id) ||
        typeof item.createdAt !== 'string' || !Number.isFinite(Date.parse(item.createdAt)) ||
        (item.taskId !== undefined && item.taskId !== null &&
          (typeof item.taskId !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(item.taskId))) ||
        ids.has(item.id)) {
      fail('BACKUP_SOURCE_INVALID', 'owner-chat-conversation.json message ' + index + ' is invalid');
    }
    ids.add(item.id);
  }
}

function readOptionalRegularFile(filePath) {
  return readRegularFile(filePath, MAX_ENTRY_BYTES, false);
}

function exactJson(bytes, expected) {
  if (!bytes) return false;
  try { return canonicalStringify(JSON.parse(decodeUtf8Strict(bytes, 'BACKUP_SOURCE_INVALID', 'Default owner data'))) === canonicalStringify(expected); }
  catch { return false; }
}

function normalizeStorageContext(context) {
  if (!context || typeof context !== 'object') {
    fail('BACKUP_DATA_ROOT_INVALID', 'A restore context is required');
  }
  const storageEngine = context.storageEngine || 'json';
  if (!['json', 'sqlite'].includes(storageEngine)) {
    fail('BACKUP_STORAGE_ENGINE_UNSUPPORTED',
      'User Data Restore v1 supports JSON and SQLite only. Current engine is ' + storageEngine);
  }
  if (storageEngine === 'json') return { ...context, storageEngine: 'json', databaseFile: null };
  if (typeof context.agentDataDirectory !== 'string' || !path.isAbsolute(context.agentDataDirectory)) {
    fail('BACKUP_DATA_ROOT_INVALID', 'All restore roots and target paths must be absolute');
  }
  const rawDatabaseFile = context.databaseFile || path.join(context.agentDataDirectory, 'orient.db');
  if (typeof rawDatabaseFile !== 'string' || !path.isAbsolute(rawDatabaseFile)) {
    fail('BACKUP_DATA_ROOT_INVALID', 'The SQLite database path must be absolute');
  }
  return { ...context, storageEngine: 'sqlite', databaseFile: path.resolve(rawDatabaseFile) };
}

function isSqliteTableTarget(context, key) {
  return context.storageEngine === 'sqlite' && (key === 'memory' || key === 'audit');
}

function targetPaths(input) {
  const context = normalizeStorageContext(input);
  const paths = {
    memory: path.resolve(context.dataFile),
    audit: path.join(path.resolve(context.agentDataDirectory), 'memory-audit.json'),
    profile: path.join(path.resolve(context.ownerDataRoot), 'owner-work-profile.json'),
    chat: path.join(path.resolve(context.ownerDataRoot), 'owner-chat-conversation.json')
  };
  if (context.storageEngine === 'sqlite') {
    paths.memory = context.databaseFile;
    paths.audit = context.databaseFile;
  }
  return paths;
}

function readTargetState(context, targetOrKey) {
  const normalized = normalizeStorageContext(context);
  const key = typeof targetOrKey === 'string' ? targetOrKey : targetOrKey.key;
  if (isSqliteTableTarget(normalized, key)) {
    return sqliteStore().readSqliteTargetState({
      databaseFile: normalized.databaseFile, tenantId: normalized.tenantId, key
    });
  }
  const targetPath = typeof targetOrKey === 'string'
    ? targetPaths(normalized)[key] : targetOrKey.path;
  return readOptionalRegularFile(targetPath);
}

function inspectRestoreTargets({
  repoRoot, ownerDataRoot, dataFile, agentDataDirectory, tenantId,
  storageEngine = 'json', databaseFile
}) {
  const context = normalizeStorageContext({
    repoRoot, ownerDataRoot, dataFile, agentDataDirectory, tenantId, storageEngine, databaseFile
  });
  if (![repoRoot, ownerDataRoot, dataFile, agentDataDirectory].every(value =>
    typeof value === 'string' && path.isAbsolute(value))) {
    fail('BACKUP_DATA_ROOT_INVALID', 'All restore roots and target paths must be absolute');
  }
  assertDataRootLayout(repoRoot, ownerDataRoot);
  const paths = targetPaths(context);
  let memoryBytes;
  let auditBytes;
  if (context.storageEngine === 'sqlite') {
    const inspected = sqliteStore().inspectSqliteRestoreTarget({
      databaseFile: context.databaseFile, tenantId
    });
    memoryBytes = inspected.snapshots.memory;
    auditBytes = inspected.snapshots.audit;
  } else {
    memoryBytes = readOptionalRegularFile(paths.memory);
    auditBytes = readOptionalRegularFile(paths.audit);
    if ((memoryBytes === null) !== (auditBytes === null)) {
      fail('BACKUP_TARGET_NOT_EMPTY', 'Memory and audit destination files must both be absent or both exist as empty arrays');
    }
    if (memoryBytes !== null) {
      const memories = parseArray(memoryBytes, 'destination memories.json');
      const audit = parseArray(auditBytes, 'destination memory-audit.json');
      validateOwnedRecords(memories, tenantId, 'destination memories.json');
      validateOwnedRecords(audit, tenantId, 'destination memory-audit.json');
      if (memories.length !== 0 || audit.length !== 0) {
        fail('BACKUP_TARGET_NOT_EMPTY', 'Memory and audit destinations must both be empty before restore');
      }
    }
  }
  const profileBytes = readOptionalRegularFile(paths.profile);
  const chatBytes = readOptionalRegularFile(paths.chat);
  if (profileBytes !== null && !exactJson(profileBytes, DEFAULT_PROFILE)) {
    fail('BACKUP_TARGET_NOT_EMPTY', 'The owner work profile destination is not at its default state');
  }
  if (chatBytes !== null && !exactJson(chatBytes, DEFAULT_CHAT)) {
    fail('BACKUP_TARGET_NOT_EMPTY', 'The owner chat destination is not at its default state');
  }
  return {
    paths,
    snapshots: { memory: memoryBytes, audit: auditBytes, profile: profileBytes, chat: chatBytes }
  };
}

function readOwnerIdentityBytes(ownerStatePath) {
  assertNoSymlinkPath(path.dirname(ownerStatePath));
  let descriptor;
  try {
    descriptor = fs.openSync(ownerStatePath, fs.constants.O_RDONLY |
      (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  } catch (error) {
    if (error.code === 'ENOENT') fail('BACKUP_OWNER_IDENTITY_MISSING', 'The local owner identity file is missing');
    fail('BACKUP_OWNER_IDENTITY_UNSAFE', 'The local owner identity file cannot be opened safely', error);
  }
  try {
    const before = fs.fstatSync(descriptor);
    if (!before.isFile() || before.nlink !== 1 ||
        (typeof process.getuid === 'function' && before.uid !== process.getuid()) ||
        before.size < 2 || before.size > MAX_OWNER_STATE_BYTES ||
        (process.platform !== 'win32' && (before.mode & 0o7777) !== 0o600)) {
      fail('BACKUP_OWNER_IDENTITY_UNSAFE', 'The local owner identity file failed ownership, mode, or size verification');
    }
    const bytes = fs.readFileSync(descriptor);
    const after = fs.fstatSync(descriptor);
    if (before.dev !== after.dev || before.ino !== after.ino ||
        before.size !== after.size || before.mtimeMs !== after.mtimeMs ||
        before.ctimeMs !== after.ctimeMs || bytes.length !== before.size) {
      fail('BACKUP_OWNER_IDENTITY_CHANGED', 'The owner identity file changed while it was being verified');
    }
    return bytes;
  } finally {
    fs.closeSync(descriptor);
  }
}

function validateOwnerIdentityForOfflineRestore(state) {
  const validEmail = typeof state?.email === 'string' &&
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(state.email) &&
    state.email === state.email.trim().toLowerCase();
  if (!state || state.version !== 1 || state.username !== 'Admin' ||
      state.mustChangePassword !== false || !validEmail ||
      !Array.isArray(state.sessions) || state.sessions.length > 4096 ||
      !Array.isArray(state.loginFailures) || state.loginFailures.length > 1024 ||
      (state.passwordChangedAt !== undefined &&
        (typeof state.passwordChangedAt !== 'string' || !Number.isFinite(Date.parse(state.passwordChangedAt))))) {
    fail('BACKUP_OWNER_IDENTITY_INVALID', 'Target owner identity state has an unsupported schema or has not completed password rotation');
  }
  const sessionIds = new Set();
  for (const session of state.sessions) {
    if (!session || typeof session.digest !== 'string' || !/^[a-f0-9]{64}$/.test(session.digest) ||
        typeof session.csrfToken !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(session.csrfToken) ||
        !Number.isSafeInteger(session.expiresAt) || session.expiresAt < 0 ||
        typeof session.sessionId !== 'string' || !UUID.test(session.sessionId) ||
        sessionIds.has(session.digest)) {
      fail('BACKUP_OWNER_IDENTITY_INVALID', 'Target owner identity contains an invalid session record');
    }
    sessionIds.add(session.digest);
  }
  const failureKeys = new Set();
  const now = Date.now();
  for (const failure of state.loginFailures) {
    if (!failure || typeof failure.key !== 'string' || !/^[a-f0-9]{64}$/.test(failure.key) ||
        failureKeys.has(failure.key) ||
        !Number.isInteger(failure.count) || failure.count < 1 || failure.count > 100 ||
        !Number.isSafeInteger(failure.windowStartedAt) || failure.windowStartedAt < 0 || failure.windowStartedAt > now ||
        !Number.isSafeInteger(failure.blockedUntil) || failure.blockedUntil < 0 ||
        failure.blockedUntil > now + 86400000 ||
        (failure.keyVersion !== undefined && failure.keyVersion !== 1 && failure.keyVersion !== 2)) {
      fail('BACKUP_OWNER_IDENTITY_INVALID', 'Target owner identity contains invalid login-failure state');
    }
    failureKeys.add(failure.key);
  }
}

function verifyOwnerPasswordReadOnly({ ownerDataRoot, password }) {
  if (typeof password !== 'string' || !password || password.length > 1024) {
    fail('BACKUP_OWNER_PASSWORD_INVALID', 'Owner password is required and must not exceed 1024 characters');
  }
  const ownerStatePath = path.join(path.resolve(ownerDataRoot), 'owner.json');
  const bytes = readOwnerIdentityBytes(ownerStatePath);
  let state;
  try { state = JSON.parse(decodeUtf8Strict(bytes, 'BACKUP_OWNER_IDENTITY_INVALID', 'Owner identity state')); }
  catch (error) { if (error.code === 'BACKUP_OWNER_IDENTITY_INVALID') throw error; fail('BACKUP_OWNER_IDENTITY_INVALID', 'Owner identity state is not valid JSON'); }
  if (!state || state.mustChangePassword !== false) {
    fail('BACKUP_OWNER_PASSWORD_CHANGE_REQUIRED', 'The owner must complete the first password change before restore');
  }
  validateOwnerIdentityForOfflineRestore(state);
  let expected;
  let salt;
  let legacy = false;
  if (typeof state.passwordHash === 'string' &&
      /^(?:legacy:)?[a-f0-9]{128}:[a-f0-9]{32}$/.test(state.passwordHash)) {
    legacy = state.passwordHash.startsWith('legacy:');
    const encoded = legacy ? state.passwordHash.slice(7) : state.passwordHash;
    [expected, salt] = encoded.split(':');
  } else {
    fail('BACKUP_OWNER_IDENTITY_INVALID', 'Owner identity password verifier has an unsupported format');
  }
  const actual = crypto.scryptSync(password, legacy ? salt : Buffer.from(salt, 'hex'), 64);
  const expectedBytes = Buffer.from(expected, 'hex');
  if (expectedBytes.length !== actual.length || !crypto.timingSafeEqual(actual, expectedBytes)) {
    fail('BACKUP_OWNER_PASSWORD_REJECTED', 'The current local owner password was not accepted');
  }
  return {
    stateFile: ownerStatePath,
    identitySha256: sha256(bytes).toString('hex')
  };
}

function journalPath(agentDataDirectory) {
  return path.join(agentDataDirectory, 'restore-journal.json');
}

function stageRoot(agentDataDirectory) {
  return path.join(agentDataDirectory, '.orient-restore');
}

function stageDirectory(agentDataDirectory, restoreId) {
  return path.join(stageRoot(agentDataDirectory), restoreId);
}

function pathEntryExists(filePath) {
  try { fs.lstatSync(filePath); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

function payloadStageName(sourceId, restoreId) {
  return 'payload.' + sourceId + '.' + restoreId + '.tmp';
}

function beforeStageName(targetKey, restoreId) {
  return 'before.' + targetKey + '.' + restoreId + '.tmp';
}

function makeJournalFile({ restoreId, sequence }) {
  return '.restore-journal.' + restoreId + '.' + sequence + '.tmp';
}

function writeJournal(context, journal) {
  const agentDataDirectory = context.agentDataDirectory;
  // Reuse a temporary only when a validated active journal owns this restore id.
  cleanupJournalTemps(context, journal);
  const activePath = journalPath(agentDataDirectory);
  const next = withChecksum({ ...journal, sequence: journal.sequence + 1 });
  const temporary = path.join(agentDataDirectory, makeJournalFile({
    restoreId: next.restoreId, sequence: next.sequence
  }));
  if (Buffer.byteLength(canonicalStringify(next), 'utf8') > MAX_JOURNAL_BYTES) {
    fail('BACKUP_RESTORE_JOURNAL_TOO_LARGE', 'Restore journal exceeds the fixed 1 MiB limit');
  }
  writeExclusive(temporary, Buffer.from(canonicalStringify(next), 'utf8'));
  try {
    fs.renameSync(temporary, activePath);
    syncDirectory(agentDataDirectory);
  } catch (error) {
    try { fs.unlinkSync(temporary); } catch {}
    throw error;
  }
  return next;
}

function validateJournal(journal, inputContext) {
  const context = normalizeStorageContext(inputContext);
  const { repoRoot, ownerDataRoot, dataFile, agentDataDirectory, tenantId } = context;
  const version = journal && journal.version;
  const journalKeys = version === 1
    ? new Set(['version', 'restoreId', 'state', 'sequence', 'createdAt', 'archiveSha256', 'tenantId', 'targets', 'checksum'])
    : new Set(['version', 'restoreId', 'state', 'sequence', 'createdAt', 'archiveSha256', 'tenantId', 'targets', 'progress', 'checksum']);
  if (!journal || Object.keys(journal).some(key => !journalKeys.has(key)) ||
      !verifyJournalChecksum(journal) || ![1, 2].includes(version) ||
      !UUID.test(journal.restoreId || '') || !STATES.has(journal.state) ||
      !Number.isSafeInteger(journal.sequence) || journal.sequence < 1 ||
      typeof journal.archiveSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(journal.archiveSha256) ||
      typeof journal.createdAt !== 'string' || !Number.isFinite(Date.parse(journal.createdAt)) ||
      typeof journal.tenantId !== 'string' || !journal.tenantId || journal.tenantId !== tenantId ||
      !Array.isArray(journal.targets) || journal.targets.length !== 4) {
    fail('BACKUP_RESTORE_JOURNAL_INVALID', 'Restore journal schema or checksum is invalid');
  }
  const expectedPaths = targetPaths(context);
  for (let index = 0; index < TARGET_ORDER.length; index += 1) {
    const target = journal.targets[index];
    const key = TARGET_ORDER[index];
    const targetKeys = new Set(['key', 'path', 'existed', 'beforeFile', 'beforeSize', 'beforeSha256', 'payloadFile', 'payloadSize', 'payloadSha256']);
    if (!target || Object.keys(target).some(name => !targetKeys.has(name)) ||
        target.key !== key || target.path !== expectedPaths[key] ||
        typeof target.existed !== 'boolean' ||
        (target.existed && (typeof target.beforeFile !== 'string' ||
          target.beforeFile !== beforeStageName(key, journal.restoreId) ||
          !Number.isSafeInteger(target.beforeSize) || target.beforeSize < 0 ||
          typeof target.beforeSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(target.beforeSha256))) ||
        (!target.existed && (target.beforeFile !== null || target.beforeSize !== null ||
          target.beforeSha256 !== null)) ||
        typeof target.payloadFile !== 'string' ||
        target.payloadFile !== payloadStageName(SOURCE_BY_NAME[
          key === 'memory' ? 'memories.json' :
          key === 'audit' ? 'memory-audit.json' :
          key === 'profile' ? 'owner-work-profile.json' : 'owner-chat-conversation.json'
        ].sourceId, journal.restoreId) ||
        !Number.isSafeInteger(target.payloadSize) || target.payloadSize < 0 ||
        target.payloadSize > MAX_ENTRY_BYTES ||
        typeof target.payloadSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(target.payloadSha256)) {
      fail('BACKUP_RESTORE_JOURNAL_INVALID', 'Restore journal target metadata is invalid');
    }
  }
  if (version === 2) validateProgressSchema(journal);
  return journal;
}

function validateProgressSchema(journal) {
  if (!Array.isArray(journal.progress) || journal.progress.length !== TARGET_ORDER.length) {
    fail('BACKUP_RESTORE_JOURNAL_INVALID', 'Version 2 restore journal requires four ordered progress records');
  }
  let previousSequence = 0;
  let pendingSeen = false;
  let activeStarted = false;
  let allApplied = true;
  for (let index = 0; index < TARGET_ORDER.length; index += 1) {
    const item = journal.progress[index];
    const keys = new Set(['key', 'status', 'startedSequence', 'appliedSequence']);
    if (!item || Object.keys(item).some(key => !keys.has(key)) ||
        item.key !== TARGET_ORDER[index] ||
        !['PENDING', 'STARTED', 'APPLIED'].includes(item.status)) {
      fail('BACKUP_RESTORE_JOURNAL_INVALID', 'Version 2 progress record is invalid or out of target order');
    }
    if (item.status === 'PENDING') {
      pendingSeen = true;
      allApplied = false;
      if (item.startedSequence !== null || item.appliedSequence !== null) {
        fail('BACKUP_RESTORE_JOURNAL_INVALID', 'PENDING progress cannot contain transition sequences');
      }
      continue;
    }
    if (pendingSeen || !Number.isSafeInteger(item.startedSequence) ||
        item.startedSequence < 1 || item.startedSequence > journal.sequence ||
        item.startedSequence <= previousSequence) {
      fail('BACKUP_RESTORE_JOURNAL_INVALID', 'Progress startedSequence values must increase in target order');
    }
    previousSequence = item.startedSequence;
    if (item.status === 'STARTED') {
      allApplied = false;
      if (activeStarted || item.appliedSequence !== null) {
        fail('BACKUP_RESTORE_JOURNAL_INVALID', 'Only the next unapplied target may be STARTED');
      }
      activeStarted = true;
      continue;
    }
    if (activeStarted) {
      fail('BACKUP_RESTORE_JOURNAL_INVALID', 'A later target cannot be applied before the started target');
    }
    if (!Number.isSafeInteger(item.appliedSequence) ||
        item.appliedSequence <= item.startedSequence ||
        item.appliedSequence > journal.sequence ||
        item.appliedSequence <= previousSequence) {
      fail('BACKUP_RESTORE_JOURNAL_INVALID', 'APPLIED progress requires a later durable appliedSequence');
    }
    previousSequence = item.appliedSequence;
  }
  if (journal.sequence < previousSequence ||
      (journal.state === 'COMMITTED' && !allApplied) ||
      (['VALIDATING', 'STAGING', 'PREPARED'].includes(journal.state) &&
        journal.progress.some(item => item.status !== 'PENDING'))) {
    fail('BACKUP_RESTORE_JOURNAL_INVALID', 'Progress sequences or states conflict with the journal phase');
  }
}

function readJournal(context) {
  const activePath = journalPath(context.agentDataDirectory);
  const bytes = readRegularFile(activePath, MAX_JOURNAL_BYTES);
  let journal;
  try { journal = JSON.parse(decodeUtf8Strict(bytes, 'BACKUP_RESTORE_JOURNAL_INVALID', 'Restore journal')); }
  catch (error) { if (error.code === 'BACKUP_RESTORE_JOURNAL_INVALID') throw error; fail('BACKUP_RESTORE_JOURNAL_INVALID', 'Restore journal JSON is corrupt'); }
  return validateJournal(journal, context);
}

function inspectRestoreJournal(inputContext) {
  const context = normalizeStorageContext(inputContext);
  const journal = readJournal(context);
  return {
    version: journal.version,
    progress: journal.version === 2 ? journal.progress.map(item => ({ ...item })) : null,
    restoreId: journal.restoreId,
    state: journal.state,
    sequence: journal.sequence,
    createdAt: journal.createdAt,
    archiveSha256: journal.archiveSha256,
    tenantId: journal.tenantId,
    targets: journal.targets.map(({ key, path: targetPath, existed }) => ({
      key, path: targetPath, existed
    }))
  };
}

function targetKeyForName(name) {
  return SOURCE_BY_NAME[name].targetKey;
}

function makeTargets(parsed, inspected, restoreId) {
  const entriesByName = new Map(parsed.manifest.entries.map(entry => [entry.name, entry]));
  const nameByKey = {
    memory: 'memories.json', audit: 'memory-audit.json',
    profile: 'owner-work-profile.json', chat: 'owner-chat-conversation.json'
  };
  return TARGET_ORDER.map(key => {
    const name = nameByKey[key];
    const entry = entriesByName.get(name);
    const before = inspected.snapshots[key];
    return {
      key,
      path: inspected.paths[key],
      existed: before !== null,
      beforeFile: before === null ? null : beforeStageName(key, restoreId),
      beforeSize: before === null ? null : before.length,
      beforeSha256: before === null ? null : sha256(before).toString('hex'),
      payloadFile: payloadStageName(entry.sourceId, restoreId),
      payloadSize: entry.size,
      payloadSha256: entry.sha256
    };
  });
}

function assertTargetUnchanged(context, target, beforeBytes, payloadBytes) {
  const current = readTargetState(context, target);
  if (beforeBytes === null) {
    if (current !== null) fail('BACKUP_RESTORE_TARGET_CHANGED', 'A restore target appeared after preflight; refusing to overwrite it');
  } else if (!current || !current.equals(beforeBytes)) {
    fail('BACKUP_RESTORE_TARGET_CHANGED', 'A restore target changed after preflight; refusing to overwrite it');
  }
}

function assertProgressMatchesTargets(inputContext, journal, phase = journal.state) {
  const context = normalizeStorageContext(inputContext);
  if (journal.version === 1) return;
  const progressByKey = new Map(journal.progress.map(item => [item.key, item]));
  for (const target of journal.targets) {
    const progress = progressByKey.get(target.key);
    const current = readTargetState(context, target);
    const beforeMatches = target.existed
      ? current !== null && sha256(current).toString('hex') === target.beforeSha256
      : current === null;
    const afterMatches = current !== null &&
      sha256(current).toString('hex') === target.payloadSha256;
    let accepted = false;
    if (progress.status === 'PENDING') {
      accepted = beforeMatches;
    } else if (phase === 'APPLYING') {
      accepted = progress.status === 'STARTED'
        ? beforeMatches || afterMatches
        : progress.status === 'APPLIED' && afterMatches;
    } else if (phase === 'ROLLING_BACK') {
      accepted = beforeMatches || afterMatches;
    }
    if (!accepted) {
      fail('BACKUP_RESTORE_PROGRESS_STATE_MISMATCH',
        'A restore target does not match the durable per-file progress record: ' + target.path);
    }
  }
}

function atomicTargetWrite(context, target, bytes, restoreId, sequence) {
  const normalized = normalizeStorageContext(context);
  if (isSqliteTableTarget(normalized, target.key)) {
    sqliteStore().writeSqliteTargetState({
      databaseFile: normalized.databaseFile,
      tenantId: normalized.tenantId,
      key: target.key,
      bytes
    });
    return;
  }
  const directory = path.dirname(target.path);
  assertNoSymlinkPath(directory);
  const temporary = path.join(directory,
    '.orient-restore.' + restoreId + '.' + target.key + '.' + sequence + '.tmp');
  writeExclusive(temporary, bytes);
  try {
    fs.renameSync(temporary, target.path);
    syncDirectory(directory);
  } catch (error) {
    try { fs.unlinkSync(temporary); } catch {}
    throw error;
  }
}

function cleanupTargetTemps(journal) {
  const prefix = '.orient-restore.' + journal.restoreId + '.';
  const directories = new Map();
  for (const target of journal.targets) {
    const directory = path.dirname(target.path);
    if (!directories.has(directory)) directories.set(directory, new Set());
    directories.get(directory).add(target.key);
  }
  const pattern = new RegExp('^\\.orient-restore\\.' + journal.restoreId +
    '\\.(memory|audit|profile|chat)\\.(\\d+)\\.tmp$');
  for (const [directory, allowedKeys] of directories) {
    assertNoSymlinkPath(directory);
    let names;
    try { names = fs.readdirSync(directory); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    for (const name of names) {
      if (!name.startsWith(prefix)) continue;
      const match = pattern.exec(name);
      if (!match || !allowedKeys.has(match[1])) {
        fail('BACKUP_RESTORE_TEMP_UNSAFE', 'An unexpected restore target temporary blocks recovery');
      }
      const temporary = path.join(directory, name);
      const stat = fs.lstatSync(temporary);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 ||
          (typeof process.getuid === 'function' && stat.uid !== process.getuid()) ||
          (process.platform !== 'win32' && (stat.mode & 0o7777) !== 0o600)) {
        fail('BACKUP_RESTORE_TEMP_UNSAFE', 'A restore temporary file failed ownership or type verification');
      }
      fs.unlinkSync(temporary);
      syncDirectory(directory);
    }
  }
}
function restoreBeforeImages(inputContext, journal) {
  const context = normalizeStorageContext(inputContext);
  cleanupTargetTemps(journal);
  const directory = stageDirectory(context.agentDataDirectory, journal.restoreId);
  for (const target of [...journal.targets].reverse()) {
    const payload = readStageFile(path.join(directory, target.payloadFile),
      target.payloadSize, target.payloadSha256);
    const before = target.existed
      ? readStageFile(path.join(directory, target.beforeFile), target.beforeSize, target.beforeSha256)
      : null;
    const current = readTargetState(context, target);
    if (before !== null && current !== null && current.equals(before)) continue;
    if (before === null && current === null) continue;
    if (target.existed && current === null) {
      fail('BACKUP_RESTORE_ROLLBACK_CONFLICT', 'A pre-existing destination disappeared during restore; rollback stopped');
    }
    if (current !== null && !current.equals(payload)) {
      fail('BACKUP_RESTORE_ROLLBACK_CONFLICT',
        'A target contains data that is neither its before-image nor the staged restore payload; rollback stopped');
    }
    if (before === null) {
      fs.unlinkSync(target.path);
      syncDirectory(path.dirname(target.path));
    } else {
      atomicTargetWrite(context, target, before, journal.restoreId, journal.sequence + 1);
    }
  }
  for (const target of journal.targets) {
    const current = readTargetState(context, target);
    if (target.existed) {
      const before = readStageFile(path.join(directory, target.beforeFile), target.beforeSize, target.beforeSha256);
      if (!current || !current.equals(before)) fail('BACKUP_RESTORE_ROLLBACK_VERIFY_FAILED', 'A before-image could not be verified after rollback');
    } else if (current !== null) {
      fail('BACKUP_RESTORE_ROLLBACK_VERIFY_FAILED', 'A destination expected to be absent remains after rollback');
    }
  }
}
function cleanupJournalTemps(context, journal) {
  const activePath = journalPath(context.agentDataDirectory);
  const hasActiveJournal = pathEntryExists(activePath);
  let active = null;
  if (hasActiveJournal) {
    active = readJournal(context);
    if (active.restoreId !== journal.restoreId || active.sequence !== journal.sequence) {
      fail('BACKUP_RESTORE_JOURNAL_OWNERSHIP_LOST',
        'The validated active journal does not authorize this restore id and sequence; temporary cleanup refused');
    }
  }
  const prefix = '.restore-journal.' + journal.restoreId + '.';
  let names;
  try { names = fs.readdirSync(context.agentDataDirectory); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  const candidates = names.filter(name => name.startsWith(prefix));
  if (!hasActiveJournal && candidates.length) {
    fail('BACKUP_RESTORE_TEMP_UNOWNED',
      'Restore journal temporaries cannot be cleaned without a validated active journal for the same restore id');
  }
  const expectedName = active
    ? makeJournalFile({ restoreId: active.restoreId, sequence: active.sequence + 1 })
    : null;
  for (const name of candidates) {
    if (name !== expectedName) {
      fail('BACKUP_RESTORE_TEMP_UNEXPECTED',
        'A restore journal temporary is not the exact next sequence authorized by the active journal');
    }
    const filePath = path.join(context.agentDataDirectory, name);
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 ||
        (typeof process.getuid === 'function' && stat.uid !== process.getuid()) ||
        (process.platform !== 'win32' && (stat.mode & 0o7777) !== 0o600)) {
      fail('BACKUP_RESTORE_TEMP_UNSAFE',
        'A restore journal temporary file failed ownership or type verification');
    }
    // The active journal and exact next sequence authorize this crash artifact.
    // Its contents may be partial if the process died during the write.
    const current = fs.lstatSync(filePath);
    if (current.dev !== stat.dev || current.ino !== stat.ino ||
        current.size !== stat.size || current.mtimeMs !== stat.mtimeMs ||
        current.ctimeMs !== stat.ctimeMs) {
      fail('BACKUP_RESTORE_TEMP_UNSAFE',
        'A restore journal temporary changed during verification');
    }
    fs.unlinkSync(filePath);
    syncDirectory(context.agentDataDirectory);
  }
}

function safeCleanupStage(context, journal, keepReceipt = false) {
  cleanupJournalTemps(context, journal);
  cleanupTargetTemps(journal);
  const directory = stageDirectory(context.agentDataDirectory, journal.restoreId);
  if (!pathEntryExists(directory)) return;
  const agentStat = fs.statSync(context.agentDataDirectory);
  ensurePrivateDirectory(directory, agentStat.dev);
  let entries;
  try { entries = fs.readdirSync(directory); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  const allowed = new Set([
    ...journal.targets.map(item => item.payloadFile),
    ...journal.targets.filter(item => item.existed).map(item => item.beforeFile),
    ...(keepReceipt ? ['final-journal.json'] : [])
  ]);
  for (const name of entries) {
    if (!allowed.has(name)) fail('BACKUP_RESTORE_STAGE_UNEXPECTED_ENTRY', 'Unexpected file found in restore staging directory; cleanup refused');
  }
  for (const name of entries) {
    if (keepReceipt && name === 'final-journal.json') continue;
    fs.unlinkSync(path.join(directory, name));
  }
  if (!keepReceipt) {
    fs.rmdirSync(directory);
    syncDirectory(path.dirname(directory));
  } else {
    syncDirectory(directory);
  }
}

function finalizeReceipt(context, journal) {
  const directory = stageDirectory(context.agentDataDirectory, journal.restoreId);
  const activePath = journalPath(context.agentDataDirectory);
  const receiptPath = path.join(directory, 'final-journal.json');
  let activeBytes;
  try { activeBytes = readRegularFile(activePath, MAX_JOURNAL_BYTES); }
  catch (error) {
    if (error.code === 'BACKUP_SOURCE_MISSING') {
      // An already-published final receipt is the durable completion marker.
      const receiptBytes = readRegularFile(receiptPath, MAX_JOURNAL_BYTES);
      let receipt;
      try { receipt = JSON.parse(decodeUtf8Strict(receiptBytes, 'BACKUP_RESTORE_RECEIPT_INVALID', 'Final restore receipt')); }
      catch { fail('BACKUP_RESTORE_RECEIPT_INVALID', 'The published final restore receipt is corrupt'); }
      const validatedReceipt = validateJournal(receipt, context);
      if (validatedReceipt.restoreId !== journal.restoreId ||
          validatedReceipt.state !== journal.state ||
          validatedReceipt.sequence !== journal.sequence) {
        fail('BACKUP_RESTORE_RECEIPT_CONFLICT', 'The published final receipt does not match the completed restore');
      }
      return;
    }
    throw error;
  }
  let activeJournal;
  try { activeJournal = JSON.parse(decodeUtf8Strict(activeBytes, 'BACKUP_RESTORE_JOURNAL_INVALID', 'Active restore journal')); }
  catch { fail('BACKUP_RESTORE_JOURNAL_INVALID', 'Active restore journal is corrupt during receipt finalization'); }
  const validatedActive = validateJournal(activeJournal, context);
  if (validatedActive.restoreId !== journal.restoreId ||
      validatedActive.state !== journal.state ||
      validatedActive.sequence !== journal.sequence ||
      validatedActive.checksum !== journal.checksum) {
    fail('BACKUP_RESTORE_JOURNAL_OWNERSHIP_LOST', 'Active restore journal changed before finalization');
  }
  let receiptAlreadyPublished = false;
  try {
    const existingReceipt = readRegularFile(receiptPath, MAX_JOURNAL_BYTES);
    if (!existingReceipt.equals(activeBytes)) {
      fail('BACKUP_RESTORE_RECEIPT_CONFLICT', 'An existing final receipt does not match the active restore journal');
    }
    receiptAlreadyPublished = true;
  } catch (error) {
    if (error.code !== 'BACKUP_SOURCE_MISSING') throw error;
  }
  // Do not discard rollback material until both journal and any prior receipt are validated.
  safeCleanupStage(context, journal, true);
  if (receiptAlreadyPublished) fs.unlinkSync(activePath);
  else fs.renameSync(activePath, receiptPath);
  syncDirectory(directory);
  syncDirectory(context.agentDataDirectory);
}
function removeActiveJournal(context, restoreId) {
  const activePath = journalPath(context.agentDataDirectory);
  const current = readRegularFile(activePath, MAX_JOURNAL_BYTES);
  let parsed;
  try { parsed = JSON.parse(decodeUtf8Strict(current, 'BACKUP_RESTORE_JOURNAL_INVALID', 'Active restore journal')); } catch {}
  if (!parsed || parsed.restoreId !== restoreId) {
    fail('BACKUP_RESTORE_JOURNAL_OWNERSHIP_LOST', 'Active restore journal changed; refusing to remove another restore');
  }
  fs.unlinkSync(activePath);
  syncDirectory(context.agentDataDirectory);
}

function verifyTargetsAgainstJournal(inputContext, journal, expectedState) {
  const context = normalizeStorageContext(inputContext);
  for (const target of journal.targets) {
    let expectedHash;
    let shouldExist;
    if (expectedState === 'committed') {
      expectedHash = target.payloadSha256;
      shouldExist = true;
    } else if (expectedState === 'before') {
      expectedHash = target.beforeSha256;
      shouldExist = target.existed;
    } else {
      fail('BACKUP_RESTORE_STATE_INVALID', 'Unknown target verification state');
    }
    const current = readTargetState(context, target);
    if (!shouldExist) {
      if (current !== null) {
        fail('BACKUP_RESTORE_TARGET_STATE_MISMATCH',
          'A restore target exists but the journal requires it to remain absent: ' + target.path);
      }
      continue;
    }
    if (!current || sha256(current).toString('hex') !== expectedHash) {
      fail('BACKUP_RESTORE_TARGET_STATE_MISMATCH',
        'A restore target does not match the journaled SHA-256: ' + target.path);
    }
  }
}

function recoverRestoreJournal(inputContext) {
  assertRestorePlatformSupported();
  const context = normalizeStorageContext(inputContext);
  const journal = readJournal(context);
  const directory = stageDirectory(context.agentDataDirectory, journal.restoreId);
  const stageParent = stageRoot(context.agentDataDirectory);
  const agentStat = fs.statSync(context.agentDataDirectory);
  if (pathEntryExists(stageParent)) ensurePrivateDirectory(stageParent, agentStat.dev);
  if (pathEntryExists(directory)) ensurePrivateDirectory(directory, agentStat.dev);

  if (journal.state === 'VALIDATING' || journal.state === 'STAGING' || journal.state === 'PREPARED') {
    // These states precede APPLYING: prove every destination is still exactly at its
    // journaled before-image (including absence), then durably record ROLLED_BACK.
    verifyTargetsAgainstJournal(context, journal, 'before');
    const rolledBack = writeJournal(context, { ...journal, state: 'ROLLED_BACK' });
    // VALIDATING can be interrupted before the per-restore directory exists.
    // Create its private receipt directory only after proving live targets unchanged.
    ensurePrivateDirectory(stageParent, agentStat.dev);
    ensurePrivateDirectory(directory, agentStat.dev);
    finalizeReceipt(context, rolledBack);
    return { recovered: true, action: 'discard-unapplied-restore' };
  }
  if (journal.state === 'APPLYING' || journal.state === 'ROLLING_BACK') {
    assertProgressMatchesTargets(context, journal, journal.state);
    const rolling = journal.state === 'ROLLING_BACK'
      ? journal
      : writeJournal(context, { ...journal, state: 'ROLLING_BACK' });
    restoreBeforeImages(context, rolling);
    const rolledBack = writeJournal(context, { ...rolling, state: 'ROLLED_BACK' });
    finalizeReceipt(context, rolledBack);
    return { recovered: true, action: 'rolled-back-incomplete-restore' };
  }
  if (journal.state === 'COMMITTED' || journal.state === 'ROLLED_BACK') {
    // A terminal journal is not proof that live files still match its outcome.
    verifyTargetsAgainstJournal(context, journal,
      journal.state === 'COMMITTED' ? 'committed' : 'before');
    finalizeReceipt(context, journal);
    return { recovered: true, action: 'finalized-completed-restore' };
  }
  fail('BACKUP_RESTORE_JOURNAL_INVALID', 'Unknown restore journal state; startup remains blocked');
}

function buildContext({
  repoRoot, ownerDataRoot, dataFile, agentDataDirectory, tenantId,
  storageEngine = 'json', databaseFile
}) {
  if (![repoRoot, ownerDataRoot, dataFile, agentDataDirectory].every(value =>
    typeof value === 'string' && path.isAbsolute(value))) {
    fail('BACKUP_DATA_ROOT_INVALID', 'All restore roots and target paths must be absolute');
  }
  assertDataRootLayout(repoRoot, ownerDataRoot);
  return normalizeStorageContext({
    repoRoot: path.resolve(repoRoot),
    ownerDataRoot: path.resolve(ownerDataRoot),
    dataFile: path.resolve(dataFile),
    agentDataDirectory: path.resolve(agentDataDirectory),
    tenantId,
    storageEngine,
    databaseFile
  });
}

function restoreArchive({
  repoRoot, ownerDataRoot, dataFile, agentDataDirectory, tenantId,
  archivePath, password, storageEngine = 'json', databaseFile
}) {
  assertRestorePlatformSupported();
  const context = buildContext({
    repoRoot, ownerDataRoot, dataFile, agentDataDirectory, tenantId,
    storageEngine, databaseFile
  });
  const parsed = parseArchive(archivePath, tenantId);
  const inspected = inspectRestoreTargets({ ...context });
  const identity = verifyOwnerPasswordReadOnly({ ownerDataRoot, password });
  const active = journalPath(context.agentDataDirectory);
  const memoryJournal = path.join(context.agentDataDirectory, 'memory-transaction-journal.json');
  if (pathEntryExists(active) || pathEntryExists(memoryJournal)) {
    fail('BACKUP_RECOVERY_JOURNALS_CONFLICT', 'A recovery journal already exists; inspect and recover it before starting another restore');
  }

  const restoreId = crypto.randomUUID();
  const directory = stageDirectory(context.agentDataDirectory, restoreId);
  const agentStat = fs.statSync(context.agentDataDirectory);
  // Establish and verify the private staging parent before publishing any journal.
  ensurePrivateDirectory(stageRoot(context.agentDataDirectory), agentStat.dev);
  syncDirectory(context.agentDataDirectory);
  try {
    fs.lstatSync(directory);
    fail('BACKUP_RESTORE_STAGE_EXISTS', 'The restore staging directory already exists');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const targets = makeTargets(parsed, inspected, restoreId);
  let journal = {
    version: 2,
    progress: TARGET_ORDER.map(key => ({
      key, status: 'PENDING', startedSequence: null, appliedSequence: null
    })),
    restoreId,
    state: 'VALIDATING',
    sequence: 0,
    createdAt: new Date().toISOString(),
    archiveSha256: parsed.archiveSha256,
    tenantId,
    targets
  };
  journal = writeJournal(context, journal);

  try {
    journal = writeJournal(context, { ...journal, state: 'STAGING' });
    fs.mkdirSync(directory, { mode: 0o700 });
    fs.chmodSync(directory, 0o700);
    const stageStat = fs.lstatSync(directory);
    if (!stageStat.isDirectory() || stageStat.isSymbolicLink() ||
        stageStat.dev !== agentStat.dev ||
        (typeof process.getuid === 'function' && stageStat.uid !== process.getuid()) ||
        (stageStat.mode & 0o7777) !== 0o700) {
      fail('BACKUP_RESTORE_PATH_UNSAFE', 'Restore staging directory could not be created securely');
    }
    syncDirectory(stageRoot(context.agentDataDirectory));
    const nameByKey = {
      memory: 'memories.json', audit: 'memory-audit.json',
      profile: 'owner-work-profile.json', chat: 'owner-chat-conversation.json'
    };
    for (const target of targets) {
      const payload = parsed.payloads.get(nameByKey[target.key]);
      const payloadPath = path.join(directory, target.payloadFile);
      writeExclusive(payloadPath, payload);
      readStageFile(payloadPath, target.payloadSize, target.payloadSha256);
      if (target.existed) {
        const beforePath = path.join(directory, target.beforeFile);
        writeExclusive(beforePath, inspected.snapshots[target.key]);
        readStageFile(beforePath, target.beforeSize, target.beforeSha256);
      }
    }
    syncDirectory(directory);
    journal = writeJournal(context, { ...journal, state: 'PREPARED' });
    journal = writeJournal(context, { ...journal, state: 'APPLYING' });

    for (const target of targets) {
      const payload = readStageFile(path.join(directory, target.payloadFile),
        target.payloadSize, target.payloadSha256);
      const before = target.existed
        ? readStageFile(path.join(directory, target.beforeFile), target.beforeSize, target.beforeSha256)
        : null;
      assertTargetUnchanged(context, target, before, payload);
      const progressIndex = TARGET_ORDER.indexOf(target.key);
      if (journal.version === 2) {
        const startedSequence = journal.sequence + 1;
        const progress = journal.progress.map(item => ({ ...item }));
        progress[progressIndex] = {
          ...progress[progressIndex], status: 'STARTED', startedSequence
        };
        journal = writeJournal(context, { ...journal, progress });
      }
      atomicTargetWrite(context, target, payload, restoreId, journal.sequence + 1);
      const written = readTargetState(context, target);
      if (!written || sha256(written).toString('hex') !== target.payloadSha256) {
        fail('BACKUP_RESTORE_APPLY_VERIFY_FAILED', 'A restored target did not match its staged payload');
      }
      if (journal.version === 2) {
        const appliedSequence = journal.sequence + 1;
        const progress = journal.progress.map(item => ({ ...item }));
        progress[progressIndex] = {
          ...progress[progressIndex], status: 'APPLIED', appliedSequence
        };
        journal = writeJournal(context, { ...journal, progress });
      }
    }
    const afterIdentity = readRegularFile(identity.stateFile, MAX_OWNER_STATE_BYTES);
    if (sha256(afterIdentity).toString('hex') !== identity.identitySha256) {
      fail('BACKUP_RESTORE_OWNER_IDENTITY_CHANGED', 'Owner identity changed during restore; refusing to mark the restore committed');
    }
    journal = writeJournal(context, { ...journal, state: 'COMMITTED' });
    finalizeReceipt(context, journal);
    return {
      ok: true, restoreId, archiveSha256: parsed.archiveSha256,
      receiptPath: path.join(directory, 'final-journal.json'), restoredTargets: 4
    };
  } catch (error) {
    let current;
    try { current = readJournal(context); } catch (journalError) {
      const fatal = new Error('Restore failed and the durable journal cannot be read; startup must remain blocked');
      fatal.code = 'BACKUP_RESTORE_RECOVERY_REQUIRED';
      fatal.cause = error;
      fatal.journalError = journalError;
      throw fatal;
    }
    if (current.state === 'COMMITTED') {
      const committed = new Error('Restore is committed; receipt finalization must complete during recovery');
      committed.code = 'BACKUP_RESTORE_COMMITTED_FINALIZATION_REQUIRED';
      committed.cause = error;
      throw committed;
    }
    if (current.state === 'APPLYING' || current.state === 'ROLLING_BACK') {
      try {
        assertProgressMatchesTargets(context, current, current.state);
        const rolling = current.state === 'ROLLING_BACK'
          ? current
          : writeJournal(context, { ...current, state: 'ROLLING_BACK' });
        restoreBeforeImages(context, rolling);
        const rolledBack = writeJournal(context, { ...rolling, state: 'ROLLED_BACK' });
        finalizeReceipt(context, rolledBack);
      } catch (rollbackError) {
        const fatal = new Error('Restore failed and rollback could not be verified; startup must remain blocked');
        fatal.code = 'BACKUP_RESTORE_ROLLBACK_FAILED';
        fatal.cause = error;
        fatal.rollbackError = rollbackError;
        throw fatal;
      }
      const rolled = new Error('Restore did not complete; all targets were returned to their before-images');
      rolled.code = 'BACKUP_RESTORE_ROLLED_BACK';
      rolled.cause = error;
      throw rolled;
    }
    try {
      safeCleanupStage(context, current, false);
      removeActiveJournal(context, restoreId);
    } catch (cleanupError) {
      const fatal = new Error('Restore did not modify live targets, but staging cleanup requires recovery');
      fatal.code = 'BACKUP_RESTORE_CLEANUP_REQUIRED';
      fatal.cause = error;
      fatal.cleanupError = cleanupError;
      throw fatal;
    }
    throw error;
  }
}

module.exports = {
  parseArchive, inspectRestoreTargets, inspectRestoreJournal, validateProfile, validateChat,
  verifyOwnerPasswordReadOnly, restoreArchive, recoverRestoreJournal,
  canonicalStringify, withChecksum, verifyJournalChecksum, validateJournal,
  DEFAULT_PROFILE, DEFAULT_CHAT, cleanupJournalTemps
};
