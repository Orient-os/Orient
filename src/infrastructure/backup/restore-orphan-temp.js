'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { assertRestorePlatformSupported } = require('./restore-platform-guard');
const { assertDataRootLayout } = require('./data-export-service');
const { readRecoveryDirectoryNames } = require('./recovery-directory-scan');

const ORPHAN_PREFIX = '.restore-journal.';
const ORPHAN_PATTERN = /^\.restore-journal\.([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.(\d+)\.tmp$/i;
const CONFIRMATION_TOKEN = 'RECOVER-ORIENT-RESTORE-ORPHAN';
const MAX_JOURNAL_BYTES = 1024 * 1024;
const QUARANTINE_DIRECTORY = '.restore-orphan-quarantine';

function fail(code, message, cause) {
  const error = new Error(message);
  error.code = code;
  if (cause) error.cause = cause;
  throw error;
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
      if (fs.lstatSync(current).isSymbolicLink()) {
        fail('BACKUP_RESTORE_ORPHAN_TEMP_UNSAFE',
          'Orphan restore-temp paths must not contain symbolic links');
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

function isSafeCandidateStat(stat) {
  return Boolean(stat) && stat.isFile() && !stat.isSymbolicLink() &&
    stat.nlink === 1 &&
    (typeof process.getuid !== 'function' || stat.uid === process.getuid()) &&
    (process.platform === 'win32' || (stat.mode & 0o7777) === 0o600) &&
    stat.size >= 0 && stat.size <= MAX_JOURNAL_BYTES;
}

function inspectCandidate(filePath, name) {
  const match = ORPHAN_PATTERN.exec(name);
  if (!match) {
    return {
      name, path: filePath, restoreId: null, sequence: null,
      valid: false, errorCode: 'BACKUP_RESTORE_ORPHAN_TEMP_UNSAFE'
    };
  }
  const restoreId = match[1];
  const sequence = Number(match[2]);
  let stat;
  try { stat = fs.lstatSync(filePath); }
  catch (error) {
    if (error.code === 'ENOENT') {
      return {
        name, path: filePath, restoreId, sequence,
        valid: false, errorCode: 'BACKUP_RESTORE_ORPHAN_TEMP_UNSAFE'
      };
    }
    throw error;
  }
  const valid = Number.isSafeInteger(sequence) && sequence === 1 && isSafeCandidateStat(stat);
  const candidate = {
    name,
    path: filePath,
    restoreId,
    sequence: Number.isSafeInteger(sequence) ? sequence : null,
    valid,
    size: stat.size,
    mode: stat.mode & 0o7777,
    isFile: stat.isFile(),
    isSymbolicLink: stat.isSymbolicLink(),
    nlink: stat.nlink
  };
  if (!valid) candidate.errorCode = 'BACKUP_RESTORE_ORPHAN_TEMP_UNSAFE';
  return candidate;
}

function inspectOrphanRestoreTemps(agentDataDirectory) {
  if (typeof agentDataDirectory !== 'string' || !path.isAbsolute(agentDataDirectory)) {
    fail('BACKUP_DATA_ROOT_INVALID', 'The agent data directory must be an absolute path');
  }
  const directory = path.resolve(agentDataDirectory);
  const names = readRecoveryDirectoryNames(directory);
  const candidates = names
    .filter(name => name.startsWith(ORPHAN_PREFIX))
    .sort()
    .map(name => inspectCandidate(path.join(directory, name), name));
  const present = candidates.length > 0;
  const recoverable = present && candidates.length === 1 && candidates[0].valid;
  return { present, recoverable, count: candidates.length, candidates };
}

function readVerifiedCandidate(filePath) {
  assertNoSymlinkPath(path.dirname(filePath));
  let descriptor;
  try {
    descriptor = fs.openSync(filePath, fs.constants.O_RDONLY |
      (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  } catch (error) {
    fail('BACKUP_RESTORE_ORPHAN_TEMP_UNSAFE',
      'The orphan restore-journal temporary cannot be opened safely', error);
  }
  try {
    const before = fs.fstatSync(descriptor);
    if (!isSafeCandidateStat(before)) {
      fail('BACKUP_RESTORE_ORPHAN_TEMP_UNSAFE',
        'The orphan restore-journal temporary failed ownership, mode, type, or size verification');
    }
    const bytes = fs.readFileSync(descriptor);
    const after = fs.fstatSync(descriptor);
    if (bytes.length !== before.size ||
        before.dev !== after.dev || before.ino !== after.ino ||
        before.size !== after.size || before.mtimeMs !== after.mtimeMs ||
        before.ctimeMs !== after.ctimeMs) {
      fail('BACKUP_RESTORE_ORPHAN_TEMP_UNSAFE',
        'The orphan restore-journal temporary changed while it was being verified');
    }
    return {
      bytes,
      stat: after,
      size: bytes.length,
      sha256: crypto.createHash('sha256').update(bytes).digest('hex')
    };
  } finally {
    try { fs.closeSync(descriptor); } catch {}
  }
}

function ensureQuarantineDirectory(directory, expectedDevice) {
  assertNoSymlinkPath(directory);
  if (!pathEntryExists(directory)) {
    fs.mkdirSync(directory, { mode: 0o700 });
  }
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() ||
      (typeof process.getuid === 'function' && stat.uid !== process.getuid()) ||
      (expectedDevice !== undefined && stat.dev !== expectedDevice)) {
    fail('BACKUP_RESTORE_ORPHAN_TEMP_UNSAFE',
      'The orphan quarantine directory has unsafe ownership, type, or filesystem');
  }
  if (process.platform !== 'win32' && (stat.mode & 0o7777) !== 0o700) {
    fs.chmodSync(directory, 0o700);
    if ((fs.lstatSync(directory).mode & 0o7777) !== 0o700) {
      fail('BACKUP_RESTORE_ORPHAN_TEMP_UNSAFE',
        'The orphan quarantine directory permissions could not be secured');
    }
  }
  return fs.lstatSync(directory);
}

function writePrivateFileExclusive(filePath, bytes) {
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
      fail('BACKUP_RESTORE_ORPHAN_TEMP_UNSAFE',
        'An orphan recovery receipt failed ownership or permission verification');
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
      } catch {}
    }
    throw failure;
  }
  syncDirectory(path.dirname(filePath));
}

function hasStageDirectory(agentDataDirectory, restoreId) {
  const stageRoot = path.join(agentDataDirectory, '.orient-restore');
  if (!pathEntryExists(stageRoot)) return false;
  const stageStat = fs.lstatSync(stageRoot);
  if (!stageStat.isDirectory() || stageStat.isSymbolicLink()) {
    fail('BACKUP_RESTORE_ORPHAN_TEMP_UNSAFE', 'The restore staging root is not a safe directory');
  }
  return pathEntryExists(path.join(stageRoot, restoreId));
}

function assertNoTargetTemps({ repoRoot, ownerDataRoot, agentDataDirectory }, restoreId) {
  const prefix = '.orient-restore.' + restoreId + '.';
  const directories = [path.join(repoRoot, 'data'), agentDataDirectory, ownerDataRoot];
  for (const directory of directories) {
    // Recheck the existing recovery no-symlink policy before each target scan.
    assertNoSymlinkPath(directory);
    const names = readRecoveryDirectoryNames(directory);
    if (names.some(name => name.startsWith(prefix))) {
      fail('BACKUP_RESTORE_ORPHAN_TARGET_TEMP_PRESENT',
        'A restore target temporary for this restore id exists; complete or inspect it first: ' + directory);
    }
  }
}

function recoverOrphanRestoreTemp(input) {
  assertRestorePlatformSupported();
  if (!input || typeof input !== 'object') {
    fail('BACKUP_DATA_ROOT_INVALID', 'An orphan recovery context is required');
  }
  if (input.confirmation !== CONFIRMATION_TOKEN) {
    fail('BACKUP_RESTORE_ORPHAN_CONFIRMATION_INVALID',
      'The orphan recovery confirmation token is incorrect; no files were read or changed.');
  }
  if (typeof input.reason !== 'string' || !input.reason.trim() || input.reason.length > 1024) {
    fail('BACKUP_RESTORE_ORPHAN_REASON_INVALID',
      'Orphan recovery requires a non-empty reason of at most 1024 characters; no files were read or changed.');
  }
  const storageEngine = input.storageEngine || 'json';
  // Quarantine operates solely on local filesystem evidence, never the persistence adapter.
  if (!['json', 'sqlite', 'postgres'].includes(storageEngine)) {
    fail('BACKUP_STORAGE_ENGINE_UNSUPPORTED',
      'Orphan restore-temp quarantine supports JSON, SQLite and PostgreSQL only. Current engine is ' + storageEngine);
  }
  const { repoRoot, ownerDataRoot, dataFile, agentDataDirectory } = input;
  if (![repoRoot, ownerDataRoot, dataFile, agentDataDirectory].every(value =>
    typeof value === 'string' && path.isAbsolute(value))) {
    fail('BACKUP_DATA_ROOT_INVALID', 'All orphan recovery roots and target paths must be absolute');
  }
  assertDataRootLayout(repoRoot, ownerDataRoot);
  const reason = input.reason.trim();
  const agentDirectory = path.resolve(agentDataDirectory);
  assertNoSymlinkPath(agentDirectory);
  const agentStat = fs.lstatSync(agentDirectory);
  if (!agentStat.isDirectory() || agentStat.isSymbolicLink() ||
      (typeof process.getuid === 'function' && agentStat.uid !== process.getuid())) {
    fail('BACKUP_RESTORE_ORPHAN_TEMP_UNSAFE', 'The agent data directory is not a safe directory');
  }

  if (pathEntryExists(path.join(agentDirectory, 'restore-journal.json')) ||
      pathEntryExists(path.join(agentDirectory, 'memory-transaction-journal.json'))) {
    fail('BACKUP_RESTORE_ORPHAN_ACTIVE_JOURNAL',
      'An active restore or memory transaction journal exists; recover it before quarantining an orphan temporary');
  }

  const report = inspectOrphanRestoreTemps(agentDirectory);
  if (!report.present || report.count === 0) {
    fail('BACKUP_RESTORE_ORPHAN_TEMP_MISSING',
      'No orphan restore-journal temporary exists in the agent data directory');
  }
  const invalid = report.candidates.filter(candidate => !candidate.valid);
  if (invalid.length > 0) {
    fail('BACKUP_RESTORE_ORPHAN_TEMP_UNSAFE',
      'An unexpected, non-initial, or unsafe restore-journal artifact blocks orphan recovery: ' + invalid[0].path);
  }
  const valid = report.candidates.filter(candidate => candidate.valid);
  if (valid.length !== 1) {
    fail('BACKUP_RESTORE_ORPHAN_TEMP_AMBIGUOUS',
      'Multiple orphan restore-journal temporaries are present; recovery is ambiguous and refused');
  }
  const candidate = valid[0];
  if (hasStageDirectory(agentDirectory, candidate.restoreId)) {
    fail('BACKUP_RESTORE_ORPHAN_STAGING_PRESENT',
      'A restore staging directory exists for this restore id; complete documented restore recovery first');
  }
  assertNoTargetTemps({ repoRoot, ownerDataRoot, agentDataDirectory: agentDirectory }, candidate.restoreId);

  // Re-verify the candidate immediately before acting; never follow links or trust stale metadata.
  const verified = readVerifiedCandidate(candidate.path);
  const verifiedStat = fs.lstatSync(candidate.path);
  if (!isSafeCandidateStat(verifiedStat) ||
      verifiedStat.dev !== verified.stat.dev || verifiedStat.ino !== verified.stat.ino ||
      verifiedStat.size !== verified.stat.size || verifiedStat.mtimeMs !== verified.stat.mtimeMs ||
      verifiedStat.ctimeMs !== verified.stat.ctimeMs) {
    fail('BACKUP_RESTORE_ORPHAN_TEMP_UNSAFE',
      'The orphan restore-journal temporary changed during verification');
  }

  if (candidate.path !== path.join(agentDirectory, candidate.name)) {
    fail('BACKUP_RESTORE_ORPHAN_TEMP_UNSAFE', 'The orphan candidate path is not inside the agent data directory');
  }
  const quarantineDirectory = path.join(agentDirectory, QUARANTINE_DIRECTORY);
  const quarantinedPath = path.join(quarantineDirectory, candidate.name);
  const receiptPath = path.join(quarantineDirectory, 'receipt-' + candidate.restoreId + '.json');
  if (pathEntryExists(quarantinedPath) || pathEntryExists(receiptPath)) {
    fail('BACKUP_RESTORE_ORPHAN_TEMP_CONFLICT',
      'A quarantine artifact already exists for this restore id; refusing to overwrite evidence');
  }
  ensureQuarantineDirectory(quarantineDirectory, agentStat.dev);
  if (pathEntryExists(quarantinedPath) || pathEntryExists(receiptPath)) {
    fail('BACKUP_RESTORE_ORPHAN_TEMP_CONFLICT',
      'A quarantine artifact already exists for this restore id; refusing to overwrite evidence');
  }
  const beforeRename = fs.lstatSync(candidate.path);
  if (!isSafeCandidateStat(beforeRename) ||
      beforeRename.dev !== verified.stat.dev || beforeRename.ino !== verified.stat.ino ||
      beforeRename.size !== verified.stat.size || beforeRename.mtimeMs !== verified.stat.mtimeMs ||
      beforeRename.ctimeMs !== verified.stat.ctimeMs) {
    fail('BACKUP_RESTORE_ORPHAN_TEMP_UNSAFE',
      'The orphan restore-journal temporary changed before quarantine');
  }
  fs.renameSync(candidate.path, quarantinedPath);
  syncDirectory(quarantineDirectory);
  syncDirectory(agentDirectory);

  const recoveredAt = new Date().toISOString();
  const receipt = {
    version: 1,
    kind: 'orient-restore-orphan-temp-quarantine',
    restoreId: candidate.restoreId,
    originalName: candidate.name,
    originalPath: candidate.path,
    quarantinedPath,
    size: verified.size,
    sha256: verified.sha256,
    reason,
    recoveredAt
  };
  writePrivateFileExclusive(receiptPath, Buffer.from(JSON.stringify(receipt, null, 2) + '\n', 'utf8'));
  return {
    ok: true,
    recoveredOrphanTemp: true,
    restoreId: candidate.restoreId,
    sha256: verified.sha256,
    size: verified.size,
    quarantinedPath,
    receiptPath,
    reason,
    recoveredAt
  };
}

module.exports = {
  inspectOrphanRestoreTemps,
  recoverOrphanRestoreTemp,
  ORPHAN_PREFIX,
  CONFIRMATION_TOKEN
};
