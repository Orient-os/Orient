'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const MAGIC = Buffer.from('ORIENTUE1', 'ascii');
const MAX_RAW_BYTES = 32 * 1024 * 1024;
const MAX_ENTRY_BYTES = 32 * 1024 * 1024;
const MAX_TOTAL_BYTES = 256 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_ENTRIES = 64;

function fail(code, message) {
  throw Object.assign(new Error(message), { code });
}

function pathEntryExists(target) {
  try { fs.lstatSync(target); return true; }
  catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

function assertNoSymlinkPath(target) {
  const resolved = path.resolve(target);
  const parsed = path.parse(resolved);
  let current = parsed.root;
  for (const segment of resolved.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    try {
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink()) fail('BACKUP_SOURCE_UNSAFE', 'Backup roots and destination parents must not contain symbolic links');
    } catch (error) {
      if (error.code === 'ENOENT') break;
      throw error;
    }
  }
}

function nearestExistingDirectory(target) {
  assertNoSymlinkPath(target);
  let current = path.resolve(target);
  while (true) {
    try {
      const stat = fs.statSync(current);
      if (!stat.isDirectory()) fail('BACKUP_DATA_ROOT_INVALID', 'A data root parent is not a directory');
      return { path: current, device: stat.dev };
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      const parent = path.dirname(current);
      if (parent === current) throw error;
      current = parent;
    }
  }
}

function assertSameFilesystem(paths) {
  const devices = paths.map(nearestExistingDirectory);
  if (devices.some(item => item.device !== devices[0].device)) {
    fail('BACKUP_FILESYSTEM_LAYOUT_UNSUPPORTED', 'The repository data root and owner data root must be on the same filesystem');
  }
}

function assertDataRootLayout(repoRoot, ownerDataRoot) {
  if (!path.isAbsolute(repoRoot) || !path.isAbsolute(ownerDataRoot)) {
    fail('BACKUP_DATA_ROOT_INVALID', 'Repository and owner data roots must be absolute paths');
  }
  const dataRoot = path.join(repoRoot, 'data');
  const resolvedDataRoot = path.resolve(dataRoot);
  const resolvedOwnerRoot = path.resolve(ownerDataRoot);
  if (resolvedDataRoot === resolvedOwnerRoot ||
      resolvedDataRoot.startsWith(resolvedOwnerRoot + path.sep) ||
      resolvedOwnerRoot.startsWith(resolvedDataRoot + path.sep)) {
    fail('BACKUP_DATA_ROOT_INVALID', 'Repository data and owner data roots must be separate, non-overlapping directories');
  }
  assertSameFilesystem([dataRoot, ownerDataRoot]);
  return { dataRoot, ownerDataRoot: resolvedOwnerRoot };
}

function readRegularFile(filePath, maxBytes = MAX_RAW_BYTES, required = true) {
  // Validate the directory chain separately; O_NOFOLLOW protects the opened leaf.
  assertNoSymlinkPath(path.dirname(filePath));

  let descriptor;
  try {
    // Open first, then make every security decision about the opened inode.
    // This avoids a path-stat/open TOCTOU window; O_NOFOLLOW rejects a final symlink.
    descriptor = fs.openSync(filePath,
      fs.constants.O_RDONLY |
      (fs.constants.O_NOFOLLOW || 0) |
      (fs.constants.O_NONBLOCK || 0) |
      (fs.constants.O_NOCTTY || 0));
  } catch (error) {
    if (error.code === 'ENOENT' && !required) return null;
    if (error.code === 'ENOENT') fail('BACKUP_SOURCE_MISSING', 'A required backup source is missing');
    if (['ENOTDIR', 'EACCES', 'EPERM', 'ELOOP', 'EMLINK'].includes(error.code)) {
      fail('BACKUP_SOURCE_UNSAFE', 'A backup source is not safely accessible or changed while opening');
    }
    throw error;
  }

  try {
    const openedStat = fs.fstatSync(descriptor);
    if (!openedStat.isFile() || openedStat.nlink !== 1 ||
        (typeof process.getuid === 'function' && openedStat.uid !== process.getuid())) {
      fail('BACKUP_SOURCE_UNSAFE', 'A backup source must be an owned, single-link regular file');
    }
    if (openedStat.size > maxBytes) {
      const sizeMiB = (openedStat.size / (1024 * 1024)).toFixed(2);
      fail('BACKUP_SOURCE_TOO_LARGE', path.basename(filePath) + ' is ' + sizeMiB + ' MiB and exceeds the fixed 32 MiB v1 limit');
    }

    const chunks = [];
    let total = 0;
    const chunk = Buffer.allocUnsafe(64 * 1024);
    while (true) {
      const count = fs.readSync(descriptor, chunk, 0, chunk.length, null);
      if (count === 0) break;
      total += count;
      if (total > maxBytes) {
        fail('BACKUP_SOURCE_TOO_LARGE', path.basename(filePath) + ' exceeded the fixed 32 MiB v1 limit while being read');
      }
      chunks.push(Buffer.from(chunk.subarray(0, count)));
    }
    const finalStat = fs.fstatSync(descriptor);
    if (finalStat.dev !== openedStat.dev || finalStat.ino !== openedStat.ino ||
        finalStat.size !== openedStat.size || finalStat.mtimeMs !== openedStat.mtimeMs ||
        finalStat.ctimeMs !== openedStat.ctimeMs || total !== openedStat.size) {
      fail('BACKUP_SOURCE_CHANGED', 'A backup source changed while it was being read');
    }
    return Buffer.concat(chunks, total);
  } finally {
    fs.closeSync(descriptor);
  }
}

function parseJsonArray(buffer, sourceName) {
  let value;
  try { value = JSON.parse(buffer.toString('utf8')); }
  catch { fail('BACKUP_SOURCE_INVALID', sourceName + ' is not valid JSON'); }
  if (!Array.isArray(value)) fail('BACKUP_SOURCE_INVALID', sourceName + ' must contain a JSON array');
  return value;
}

function parseJsonObject(buffer, sourceName) {
  let value;
  try { value = JSON.parse(buffer.toString('utf8')); }
  catch { fail('BACKUP_SOURCE_INVALID', sourceName + ' is not valid JSON'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    fail('BACKUP_SOURCE_INVALID', sourceName + ' must contain a JSON object');
  }
  return value;
}

function validateOwnedRecords(records, tenantId, sourceName) {
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    if (!record || typeof record !== 'object' || Array.isArray(record) ||
        record.tenantId !== tenantId || record.scope !== 'personal') {
      fail('BACKUP_SCOPE_MISMATCH',
        sourceName + ' record ' + index + ' has missing, untrusted, or out-of-scope ownership');
    }
  }
}

function validateProfile(buffer) {
  if (!buffer) return Buffer.from(JSON.stringify({
    version: 1, mode: 'standard', workingPreferences: '', updatedAt: null
  }) + '\n');
  const value = parseJsonObject(buffer, 'owner-work-profile.json');
  if (value.version !== 1 ||
      (value.mode !== undefined && !['standard', 'read-only-audit', 'plan-only'].includes(value.mode)) ||
      (value.workingPreferences !== undefined && (typeof value.workingPreferences !== 'string' ||
        value.workingPreferences.length > 4000 || /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(value.workingPreferences))) ||
      (value.updatedAt !== undefined && value.updatedAt !== null &&
        (typeof value.updatedAt !== 'string' || !Number.isFinite(Date.parse(value.updatedAt))))) {
    fail('BACKUP_SOURCE_INVALID', 'owner-work-profile.json has an unsupported schema');
  }
  return buffer;
}

function validateChat(buffer) {
  if (!buffer) return Buffer.from(JSON.stringify({ version: 1, messages: [] }) + '\n');
  const value = parseJsonObject(buffer, 'owner-chat-conversation.json');
  if (value.version !== 1 || !Array.isArray(value.messages) || value.messages.length > 500) {
    fail('BACKUP_SOURCE_INVALID', 'owner-chat-conversation.json has an unsupported schema');
  }
  const messageIds = new Set();
  for (let index = 0; index < value.messages.length; index += 1) {
    const message = value.messages[index];
    if (!message || typeof message !== 'object' || Array.isArray(message) ||
        !['user', 'assistant'].includes(message.role) ||
        typeof message.content !== 'string' || !message.content.trim() ||
        typeof message.id !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(message.id) ||
        message.content.length > 20000 || /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(message.content) ||
        typeof message.createdAt !== 'string' || !Number.isFinite(Date.parse(message.createdAt)) ||
        (message.taskId !== null && message.taskId !== undefined &&
          (typeof message.taskId !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(message.taskId)))) {
      fail('BACKUP_SOURCE_INVALID', 'owner-chat-conversation.json message ' + index + ' is invalid');
    }
    if (messageIds.has(message.id)) {
      fail('BACKUP_SOURCE_INVALID', 'owner-chat-conversation.json contains duplicate message ids');
    }
    messageIds.add(message.id);
  }
  // taskId remains opaque historical metadata. It is never resolved to or used to recreate a task.
  return buffer;
}

function assertArchiveDestination({ repoRoot, ownerDataRoot, destination }) {
  if (!path.isAbsolute(repoRoot) || !path.isAbsolute(ownerDataRoot)) {
    fail('BACKUP_DATA_ROOT_INVALID', 'Repository and owner data roots must be absolute paths');
  }
  if (typeof destination !== 'string' || !destination.trim()) {
    fail('BACKUP_DESTINATION_UNSAFE', 'An archive destination path is required');
  }
  const target = path.resolve(destination);
  const roots = [path.resolve(repoRoot), path.resolve(path.join(repoRoot, 'data')), path.resolve(ownerDataRoot)];
  if (roots.some(root => target === root || target.startsWith(root + path.sep))) {
    fail('BACKUP_DESTINATION_UNSAFE', 'The archive destination must be outside the repository and both ORIENT data roots');
  }
  const parent = path.dirname(target);
  assertNoSymlinkPath(parent);
  let parentStat;
  try { parentStat = fs.lstatSync(parent); }
  catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
      fail('BACKUP_DESTINATION_UNSAFE', 'The archive destination parent must already exist');
    }
    throw error;
  }
  if (!parentStat.isDirectory() || parentStat.isSymbolicLink()) {
    fail('BACKUP_DESTINATION_UNSAFE', 'The archive destination parent must be an existing real directory');
  }
  try {
    fs.lstatSync(target);
    fail('BACKUP_DESTINATION_EXISTS', 'The archive destination already exists and will not be overwritten');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  return { target, parent };
}

function makeArchive({
  repoRoot, ownerDataRoot, tenantId, appVersion, destination,
  storageEngine = 'json', databaseFile
}) {
  if (process.platform !== 'linux') fail('BACKUP_PLATFORM_UNSUPPORTED', 'User Data Export v1 is supported on Linux only');
  if (!['json', 'sqlite'].includes(storageEngine)) {
    fail('BACKUP_STORAGE_ENGINE_UNSUPPORTED',
      'User Data Export v1 supports JSON and SQLite only. Current engine is ' + storageEngine);
  }
  if (!path.isAbsolute(repoRoot) || !path.isAbsolute(ownerDataRoot)) {
    fail('BACKUP_DATA_ROOT_INVALID', 'Repository and owner data roots must be absolute paths');
  }
  if (typeof tenantId !== 'string' || !tenantId.trim()) fail('BACKUP_SCOPE_INVALID', 'A configured default tenant is required');
  const dataRoot = path.join(repoRoot, 'data');
  const resolvedDataRoot = path.resolve(dataRoot);
  const resolvedOwnerRoot = path.resolve(ownerDataRoot);
  if (resolvedDataRoot === resolvedOwnerRoot ||
      resolvedDataRoot.startsWith(resolvedOwnerRoot + path.sep) ||
      resolvedOwnerRoot.startsWith(resolvedDataRoot + path.sep)) {
    fail('BACKUP_DATA_ROOT_INVALID', 'Repository data and owner data roots must be separate, non-overlapping directories');
  }
  assertSameFilesystem([dataRoot, ownerDataRoot]);
  const destinationInfo = assertArchiveDestination({ repoRoot, ownerDataRoot, destination });

  const agentDirectory = path.join(dataRoot, 'agent');
  let memoryBytes;
  let auditBytes;
  if (storageEngine === 'sqlite') {
    if (pathEntryExists(path.join(agentDirectory, 'restore-journal.json'))) {
      fail('BACKUP_RESTORE_RECOVERY_REQUIRED',
        'A restore recovery journal exists; complete restore recovery before export');
    }
    if (pathEntryExists(path.join(agentDirectory, 'memory-transaction-journal.json'))) {
      fail('BACKUP_SQLITE_JSON_JOURNAL_UNEXPECTED',
        'A JSON memory transaction journal exists while SQLite is selected; recover it before export');
    }
    // Load node:sqlite only when SQLite export is actually selected.
    const sqliteStore = require('./sqlite-backup-store');
    const sqlitePath = sqliteStore.resolveDatabaseFile({
      databaseFile, agentDataDirectory: agentDirectory
    });
    const sources = sqliteStore.readSqliteExportSources({
      databaseFile: sqlitePath, tenantId,
      maxEntryBytes: MAX_ENTRY_BYTES, maxTotalBytes: MAX_TOTAL_BYTES
    });
    memoryBytes = sources.memoryBytes;
    auditBytes = sources.auditBytes;
  } else {
    const memoryPath = path.join(dataRoot, 'memories.json');
    const auditPath = path.join(agentDirectory, 'memory-audit.json');
    const journalPath = path.join(agentDirectory, 'memory-transaction-journal.json');
    const memoryArtifacts = [
      journalPath, journalPath + '.lock', journalPath + '.lock.recovery',
      memoryPath + '.lock', memoryPath + '.init-lock'
    ];
    if (memoryArtifacts.some(pathEntryExists)) {
      fail('MEMORY_RECOVERY_REQUIRED', 'A memory transaction journal or memory write lock exists; run normal ORIENT recovery, stop ORIENT, then retry');
    }
    const agentNames = fs.readdirSync(agentDirectory);
    if (agentNames.some(name => name.startsWith('memory-transaction-journal.json.txn.'))) {
      fail('MEMORY_RECOVERY_REQUIRED', 'A memory transaction temporary artifact exists; run normal ORIENT recovery, stop ORIENT, then retry');
    }
    const auditName = path.basename(auditPath);
    const memoryName = path.basename(memoryPath);
    if (agentNames.some(name => name === auditName + '.lock' ||
        name.startsWith(auditName + '.') && name.endsWith('.tmp') ||
        name.startsWith(auditName + '.txn.')) ||
        fs.readdirSync(dataRoot).some(name =>
          name.startsWith(memoryName + '.init.') || name.startsWith(memoryName + '.tmp.') ||
          name.startsWith(memoryName + '.txn.'))) {
      fail('BACKUP_SOURCE_BUSY', 'A memory or audit write lock/temporary file exists; stop and recover ORIENT before export');
    }

    memoryBytes = readRegularFile(memoryPath);
    auditBytes = readRegularFile(auditPath);
    const memories = parseJsonArray(memoryBytes, 'memories.json');
    const audit = parseJsonArray(auditBytes, 'memory-audit.json');
    validateOwnedRecords(memories, tenantId, 'memories.json');
    validateOwnedRecords(audit, tenantId, 'memory-audit.json');
  }

  const profilePath = path.join(ownerDataRoot, 'owner-work-profile.json');
  const chatPath = path.join(ownerDataRoot, 'owner-chat-conversation.json');
  if (fs.existsSync(ownerDataRoot)) {
    const ownerNames = fs.readdirSync(ownerDataRoot);
    for (const sourceName of [path.basename(profilePath), path.basename(chatPath)]) {
      if (ownerNames.some(name => name.startsWith(sourceName + '.') && name.endsWith('.tmp'))) {
        fail('BACKUP_SOURCE_BUSY', 'An owner-data write temporary file exists; stop and recover ORIENT before export');
      }
    }
  }
  const profileBytes = validateProfile(readRegularFile(profilePath, MAX_RAW_BYTES, false));
  const chatBytes = validateChat(readRegularFile(chatPath, MAX_RAW_BYTES, false));

  const sources = [
    { sourceId: 'memory.personal.v1', name: 'memories.json', schemaVersion: 1, bytes: memoryBytes },
    { sourceId: 'memory.audit.personal.v1', name: 'memory-audit.json', schemaVersion: 1, bytes: auditBytes },
    { sourceId: 'owner.work-profile.v1', name: 'owner-work-profile.json', schemaVersion: 1, bytes: profileBytes },
    { sourceId: 'owner.chat-conversation.v1', name: 'owner-chat-conversation.json', schemaVersion: 1, bytes: chatBytes }
  ];
  let total = 0;
  const entries = sources.map(source => {
    if (source.bytes.length > MAX_ENTRY_BYTES) fail('BACKUP_ENTRY_TOO_LARGE', source.name + ' exceeds the fixed 32 MiB payload limit');
    total += source.bytes.length;
    return {
      sourceId: source.sourceId,
      name: source.name,
      schemaVersion: source.schemaVersion,
      size: source.bytes.length,
      sha256: crypto.createHash('sha256').update(source.bytes).digest('hex')
    };
  });
  if (entries.length > MAX_ENTRIES) fail('BACKUP_TOO_MANY_ENTRIES', 'The archive exceeds the 64-entry limit');
  if (total > MAX_TOTAL_BYTES) fail('BACKUP_TOTAL_TOO_LARGE', 'The archive exceeds the 256 MiB total payload limit');

  const manifest = {
    format: 'ORIENT-USER-EXPORT',
    formatVersion: 1,
    appVersion,
    scopeId: tenantId,
    scope: 'personal',
    createdAt: new Date().toISOString(),
    entries
  };
  const manifestBytes = Buffer.from(JSON.stringify(manifest), 'utf8');
  if (manifestBytes.length > MAX_MANIFEST_BYTES) fail('BACKUP_MANIFEST_TOO_LARGE', 'The archive manifest exceeds 1 MiB');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(manifestBytes.length, 0);
  const parts = [MAGIC, length, manifestBytes, ...sources.map(source => source.bytes)];
  const body = Buffer.concat(parts);
  const digest = crypto.createHash('sha256').update(body).digest();
  const archive = Buffer.concat([body, digest]);

  const { target, parent } = destinationInfo;
  const temporary = path.join(parent, '.' + path.basename(target) + '.' + crypto.randomUUID() + '.tmp');
  let descriptor;
  let published = false;
  try {
    descriptor = fs.openSync(temporary, 'wx', 0o600);
    fs.writeFileSync(descriptor, archive);
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = undefined;
    // link is atomic and no-clobber; never overwrite an existing user file.
    fs.linkSync(temporary, target);
    published = true;
    fs.unlinkSync(temporary);
    const dirFd = fs.openSync(parent, 'r');
    try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
  } catch (error) {
    if (descriptor !== undefined) fs.closeSync(descriptor);
    try { fs.unlinkSync(temporary); } catch {}
    if (published) {
      try { fs.unlinkSync(target); } catch (cleanupError) {
        if (cleanupError.code !== 'ENOENT') throw cleanupError;
      }
    }
    throw error;
  }
  return { destination: target, bytes: archive.length, entries: entries.length, sha256: digest.toString('hex') };
}

module.exports = {
  makeArchive, assertDataRootLayout, assertArchiveDestination, MAGIC, MAX_RAW_BYTES, MAX_ENTRY_BYTES, MAX_TOTAL_BYTES,
  MAX_MANIFEST_BYTES, MAX_ENTRIES, readRegularFile, validateOwnedRecords
};
