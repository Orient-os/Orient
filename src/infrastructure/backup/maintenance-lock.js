'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');

const LOCK_NAME = '.orient-maintenance.lock';
const CLAIM_NAME = '.orient-maintenance.recovery-claim';
const QUARANTINE_NAME = '.orient-maintenance-lock-quarantine';
const RECOVERY_CONFIRMATION = 'RECOVER-ORIENT-MAINTENANCE-LOCK';
const MAX_LOCK_BYTES = 16 * 1024;
const runtimeLockVerifiers = new WeakMap();

function pathEntryExists(target) {
  try { fs.lstatSync(target); return true; }
  catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

function processIdentity(pid = process.pid) {
  if (process.platform !== 'linux') {
    throw Object.assign(new Error('Process identity proof is supported only on Linux'), {
      code: 'BACKUP_PLATFORM_UNSUPPORTED'
    });
  }
  // Read the boot identity first: an unavailable /proc boot marker is
  // unverifiable, not proof that a recorded process is dead.
  const bootId = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  let stat;
  try {
    stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw Object.assign(new Error('Recorded process no longer exists'), {
        code: 'BACKUP_PROCESS_GONE', cause: error
      });
    }
    throw error;
  }
  const close = stat.lastIndexOf(')');
  if (close < 0) throw new Error('Cannot parse process identity');
  const fields = stat.slice(close + 2).trim().split(/\s+/);
  const startTime = fields[19];
  if (!/^\d+$/.test(startTime || '')) throw new Error('Cannot read process start identity');
  const pidNamespace = fs.readlinkSync('/proc/' + pid + '/ns/pid');
  const secondStat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
  const secondClose = secondStat.lastIndexOf(')');
  const secondStart = secondClose < 0
    ? null
    : secondStat.slice(secondClose + 2).trim().split(/\s+/)[19];
  if (secondStart !== startTime) {
    throw Object.assign(new Error('Process identity changed while it was being inspected'), {
      code: 'BACKUP_PROCESS_IDENTITY_UNSTABLE'
    });
  }
  return { pid, startTime, bootId, pidNamespace, host: os.hostname() };
}

function readLock(lockPath) {
  let descriptor;
  try {
    descriptor = fs.openSync(lockPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size < 2 || stat.size > MAX_LOCK_BYTES ||
        (typeof process.getuid === 'function' && stat.uid !== process.getuid()) ||
        (process.platform !== 'win32' && (stat.mode & 0o7777) !== 0o600)) {
      throw Object.assign(new Error('Maintenance lock is malformed'), {
        code: 'BACKUP_MAINTENANCE_LOCK_UNVERIFIED'
      });
    }
    const raw = fs.readFileSync(descriptor, 'utf8');
    const owner = JSON.parse(raw);
    if (!owner || owner.version !== 1 || !['runtime', 'maintenance'].includes(owner.kind) ||
        typeof owner.nonce !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(owner.nonce) ||
        !owner.identity || !Number.isInteger(owner.identity.pid) || owner.identity.pid < 1 ||
        typeof owner.identity.startTime !== 'string' || !/^\d+$/.test(owner.identity.startTime) ||
        typeof owner.identity.bootId !== 'string' || !owner.identity.bootId ||
        typeof owner.identity.pidNamespace !== 'string' || !owner.identity.pidNamespace ||
        typeof owner.identity.host !== 'string' || !owner.identity.host) {
      throw Object.assign(new Error('Maintenance lock owner record is invalid'), {
        code: 'BACKUP_MAINTENANCE_LOCK_UNVERIFIED'
      });
    }
    return { owner, stat };
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    if (error instanceof SyntaxError) {
      throw Object.assign(new Error('Maintenance lock JSON is corrupt'), {
        code: 'BACKUP_MAINTENANCE_LOCK_UNVERIFIED', cause: error
      });
    }
    throw error;
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
}

function classifyOwner(identity) {
  try {
    const current = processIdentity(identity.pid);
    if (current.host !== identity.host || current.pidNamespace !== identity.pidNamespace) return 'unknown';
    if (current.bootId !== identity.bootId || current.startTime !== identity.startTime) return 'stale';
    return 'active';
  } catch (error) {
    if (error.code === 'BACKUP_PROCESS_GONE' || error.code === 'ESRCH') return 'stale';
    return 'unknown';
  }
}

function inspectMaintenanceLock(lockPath) {
  let lock;
  try { lock = readLock(lockPath); }
  catch (error) {
    return { state: 'unverified', owner: null, errorCode: error.code || 'BACKUP_MAINTENANCE_LOCK_UNVERIFIED' };
  }
  if (!lock) return { state: 'absent', owner: null };
  return { state: classifyOwner(lock.owner.identity), owner: lock.owner, stat: lock.stat };
}

function validateLockDirectoryPath(repoRoot) {
  if (typeof repoRoot !== 'string' || !path.isAbsolute(repoRoot)) {
    throw Object.assign(new Error('Repository root must be absolute'), { code: 'BACKUP_DATA_ROOT_INVALID' });
  }
  const directory = path.join(repoRoot, 'data', 'agent');
  let current = path.parse(directory).root;
  for (const segment of directory.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    try {
      if (fs.lstatSync(current).isSymbolicLink()) {
        throw Object.assign(new Error('Maintenance lock directory path contains a symbolic link'), {
          code: 'BACKUP_MAINTENANCE_LOCK_UNVERIFIED'
        });
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      break;
    }
  }
  return directory;
}

function ensureLockDirectory(repoRoot) {
  const directory = validateLockDirectoryPath(repoRoot);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const directoryStat = fs.lstatSync(directory);
  if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink() ||
      (typeof process.getuid === 'function' && directoryStat.uid !== process.getuid())) {
    throw Object.assign(new Error('Maintenance lock directory is not a private application-owned directory'), {
      code: 'BACKUP_MAINTENANCE_LOCK_UNVERIFIED'
    });
  }
  for (const syncDirectory of [directory, path.dirname(directory), path.dirname(path.dirname(directory))]) {
    const syncFd = fs.openSync(syncDirectory, 'r');
    try { fs.fsyncSync(syncFd); } finally { fs.closeSync(syncFd); }
  }
  if (process.platform !== 'win32' && (directoryStat.mode & 0o7777) !== 0o700) {
    fs.chmodSync(directory, 0o700);
    const secured = fs.lstatSync(directory);
    if ((secured.mode & 0o7777) !== 0o700) {
      throw Object.assign(new Error('Maintenance lock directory permissions could not be secured'), {
        code: 'BACKUP_MAINTENANCE_LOCK_UNVERIFIED'
      });
    }
  }
  return directory;
}

function acquireMaintenanceLock({ repoRoot, kind = 'runtime' } = {}) {
  if (kind !== 'runtime' && kind !== 'maintenance') throw new TypeError('Invalid maintenance lock kind');
  if (process.platform !== 'linux') {
    const lockPath = path.join(repoRoot, 'data', 'agent', LOCK_NAME);
    if (pathEntryExists(lockPath)) {
      process.stderr.write('WARNING BACKUP_MAINTENANCE_LOCK_UNVERIFIED_NON_LINUX: Linux maintenance lock was not inspected or changed.\n');
    }
    return { supported: false, release() {} };
  }
  if (kind === 'maintenance') {
    const expectedDirectory = path.join(repoRoot, 'data', 'agent');
    let stat;
    try { stat = fs.lstatSync(expectedDirectory); }
    catch (error) {
      if (error.code === 'ENOENT') {
        throw Object.assign(new Error('The configured memory audit data directory is missing; no maintenance lock was created'), {
          code: 'BACKUP_SOURCE_MISSING'
        });
      }
      throw error;
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw Object.assign(new Error('The memory audit data directory is not a real directory'), {
        code: 'BACKUP_SOURCE_UNSAFE'
      });
    }
  }
  const directory = ensureLockDirectory(repoRoot);
  const lockPath = path.join(directory, LOCK_NAME);
  const claimPath = path.join(directory, CLAIM_NAME);
  if (pathEntryExists(claimPath)) {
    throw Object.assign(new Error('A maintenance lock recovery claim is active; retry after it is resolved'), {
      code: 'BACKUP_MAINTENANCE_RECOVERY_IN_PROGRESS'
    });
  }
  const identity = processIdentity();
  const owner = {
    version: 1,
    kind,
    nonce: crypto.randomUUID(),
    startedAt: new Date().toISOString(),
    identity
  };
  let descriptor;
  let createdStat;
  try {
    descriptor = fs.openSync(lockPath, 'wx', 0o600);
    createdStat = fs.fstatSync(descriptor);
    fs.fchmodSync(descriptor, 0o600);
    createdStat = fs.fstatSync(descriptor);
    if ((createdStat.mode & 0o7777) !== 0o600 ||
        (typeof process.getuid === 'function' && createdStat.uid !== process.getuid())) {
      throw Object.assign(new Error('Maintenance lock file permissions or ownership are unsafe'), {
        code: 'BACKUP_MAINTENANCE_LOCK_UNVERIFIED'
      });
    }
    fs.writeFileSync(descriptor, JSON.stringify(owner) + '\n', 'utf8');
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = undefined;
    if (pathEntryExists(claimPath)) {
      const current = fs.lstatSync(lockPath);
      if (current.dev === createdStat.dev && current.ino === createdStat.ino) fs.unlinkSync(lockPath);
      throw Object.assign(new Error('A recovery claim began during lock acquisition'), {
        code: 'BACKUP_MAINTENANCE_RECOVERY_IN_PROGRESS'
      });
    }
    const directoryFd = fs.openSync(directory, 'r');
    try { fs.fsyncSync(directoryFd); } finally { fs.closeSync(directoryFd); }
    let released = false;
    const releaseOnExit = () => { try { release(); } catch {} };
    const markReleased = () => {
      released = true;
      process.removeListener('exit', releaseOnExit);
    };
    const release = () => {
      if (released) return false;
      let current;
      try { current = fs.lstatSync(lockPath); }
      catch (error) { if (error.code === 'ENOENT') { markReleased(); return false; } throw error; }
      if (current.dev !== createdStat.dev || current.ino !== createdStat.ino) {
        throw Object.assign(new Error('Maintenance lock ownership changed; refusing to release another process lock'), {
          code: 'BACKUP_MAINTENANCE_LOCK_OWNERSHIP_CHANGED'
        });
      }
      const parsed = readLock(lockPath);
      if (!parsed || parsed.stat.dev !== createdStat.dev ||
          parsed.stat.ino !== createdStat.ino || parsed.owner.nonce !== owner.nonce) {
        throw Object.assign(new Error('Maintenance lock nonce changed; refusing release'), {
          code: 'BACKUP_MAINTENANCE_LOCK_OWNERSHIP_CHANGED'
        });
      }
      fs.unlinkSync(lockPath);
      markReleased();
      const dirFd = fs.openSync(directory, 'r');
      try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
      return true;
    };
    process.once('exit', releaseOnExit);
    const handle = { supported: true, lockPath, owner, release };
    if (kind === 'runtime') {
      // Capture immutable proof in the module, not fields supplied by a caller.
      const expectedNonce = owner.nonce;
      const expectedIdentity = JSON.stringify(owner.identity);
      runtimeLockVerifiers.set(handle, requestedRepoRoot => {
        if (released || path.join(path.resolve(requestedRepoRoot), 'data', 'agent', LOCK_NAME) !== lockPath ||
            pathEntryExists(claimPath)) return false;
        const named = fs.lstatSync(lockPath);
        if (!named.isFile() || named.dev !== createdStat.dev || named.ino !== createdStat.ino) return false;
        const current = readLock(lockPath);
        const after = fs.lstatSync(lockPath);
        return !pathEntryExists(claimPath) && after.dev === createdStat.dev && after.ino === createdStat.ino &&
          !!current && current.stat.dev === createdStat.dev && current.stat.ino === createdStat.ino &&
          current.owner.kind === 'runtime' && current.owner.nonce === expectedNonce &&
          JSON.stringify(current.owner.identity) === expectedIdentity &&
          JSON.stringify(processIdentity()) === expectedIdentity;
      });
    }
    return handle;
  } catch (error) {
    if (descriptor !== undefined) fs.closeSync(descriptor);
    if (createdStat) {
      try {
        const current = fs.lstatSync(lockPath);
        if (current.dev === createdStat.dev && current.ino === createdStat.ino) fs.unlinkSync(lockPath);
      } catch (cleanupError) {
        if (cleanupError.code !== 'ENOENT') {
          throw Object.assign(new Error('Could not safely clean up an incomplete maintenance lock'), {
            code: 'BACKUP_MAINTENANCE_LOCK_CLEANUP_FAILED', cause: cleanupError
          });
        }
      }
    }
    if (error.code === 'EEXIST') {
      const inspection = inspectMaintenanceLock(lockPath);
      if (inspection.state === 'stale') {
        throw Object.assign(new Error('A stale maintenance lock requires explicit operator recovery'), {
          code: 'BACKUP_MAINTENANCE_LOCK_STALE', owner: inspection.owner
        });
      }
      if (inspection.state === 'unverified' || inspection.state === 'unknown') {
        throw Object.assign(new Error('An existing maintenance lock cannot be verified; refusing startup'), {
          code: 'BACKUP_MAINTENANCE_LOCK_UNVERIFIED', owner: inspection.owner || null
        });
      }
      throw Object.assign(new Error('Another ORIENT process owns the maintenance lock; stop it before backup or startup'), {
        code: 'BACKUP_IN_PROGRESS', owner: inspection.owner || null
      });
    }
    throw error;
  }
}

function directoryStatDevice(directory) {
  return fs.statSync(directory).dev;
}

function recoverMaintenanceLock({ repoRoot, confirmation, reason } = {}) {
  if (process.platform !== 'linux') {
    throw Object.assign(new Error('Maintenance lock recovery is supported on Linux only'), {
      code: 'BACKUP_PLATFORM_UNSUPPORTED'
    });
  }
  if (confirmation !== RECOVERY_CONFIRMATION || typeof reason !== 'string' || !reason.trim()) {
    throw Object.assign(new Error('Explicit recovery confirmation and a non-empty reason are required'), {
      code: 'BACKUP_RECOVERY_CONFIRMATION_REQUIRED'
    });
  }
  if (!path.isAbsolute(repoRoot)) {
    throw Object.assign(new Error('Repository root must be absolute'), { code: 'BACKUP_DATA_ROOT_INVALID' });
  }
  const directoryPath = validateLockDirectoryPath(repoRoot);
  const lockPath = path.join(directoryPath, LOCK_NAME);
  if (!pathEntryExists(lockPath)) {
    throw Object.assign(new Error('No maintenance lock exists at the expected path'), {
      code: 'BACKUP_MAINTENANCE_LOCK_ABSENT'
    });
  }
  const directory = ensureLockDirectory(repoRoot);
  const claimPath = path.join(directory, CLAIM_NAME);
  const claim = {
    version: 1, pid: process.pid, identity: processIdentity(),
    nonce: crypto.randomUUID(), reason: reason.trim(), createdAt: new Date().toISOString()
  };
  let claimFd;
  let claimStat;
  try {
    try { claimFd = fs.openSync(claimPath, 'wx', 0o600); }
    catch (error) {
      if (error.code === 'EEXIST') {
        throw Object.assign(new Error('Another maintenance lock recovery is already claimed'), {
          code: 'BACKUP_MAINTENANCE_RECOVERY_IN_PROGRESS'
        });
      }
      throw error;
    }
    claimStat = fs.fstatSync(claimFd);
    fs.fchmodSync(claimFd, 0o600);
    claimStat = fs.fstatSync(claimFd);
    if ((claimStat.mode & 0o7777) !== 0o600 ||
        (typeof process.getuid === 'function' && claimStat.uid !== process.getuid())) {
      throw Object.assign(new Error('Maintenance recovery claim permissions or ownership are unsafe'), {
        code: 'BACKUP_MAINTENANCE_LOCK_UNVERIFIED'
      });
    }
    fs.writeFileSync(claimFd, JSON.stringify(claim) + '\n', 'utf8');
    fs.fsyncSync(claimFd);
    fs.closeSync(claimFd);
    claimFd = undefined;

    const first = inspectMaintenanceLock(lockPath);
    if (first.state !== 'stale') {
      throw Object.assign(new Error('Recovery requires proof that the owner process is gone, the host has rebooted, or the PID has been reused; unknown identity is never recoverable automatically'), {
        code: first.state === 'absent' ? 'BACKUP_MAINTENANCE_LOCK_ABSENT' :
          (first.state === 'unverified' || first.state === 'unknown' ? 'BACKUP_MAINTENANCE_LOCK_UNVERIFIED' : 'BACKUP_MAINTENANCE_LOCK_NOT_STALE'),
        state: first.state
      });
    }
    const second = readLock(lockPath);
    if (!second || second.stat.dev !== first.stat.dev ||
        second.stat.ino !== first.stat.ino || second.owner.nonce !== first.owner.nonce ||
        classifyOwner(second.owner.identity) !== 'stale') {
      throw Object.assign(new Error('Maintenance lock changed during recovery; no file was moved'), {
        code: 'BACKUP_MAINTENANCE_LOCK_CHANGED'
      });
    }
    const quarantineRoot = path.join(directory, QUARANTINE_NAME);
    try {
      if (fs.lstatSync(quarantineRoot).isSymbolicLink()) {
        throw Object.assign(new Error('Maintenance quarantine path must not be a symbolic link'), {
          code: 'BACKUP_MAINTENANCE_LOCK_UNVERIFIED'
        });
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    fs.mkdirSync(quarantineRoot, { recursive: true, mode: 0o700 });
    let quarantineRootStat = fs.lstatSync(quarantineRoot);
    if (!quarantineRootStat.isDirectory() || quarantineRootStat.isSymbolicLink() ||
        quarantineRootStat.dev !== directoryStatDevice(directory)) {
      throw Object.assign(new Error('Maintenance quarantine must be a real directory on the lock filesystem'), {
        code: 'BACKUP_MAINTENANCE_LOCK_UNVERIFIED'
      });
    }
    if ((quarantineRootStat.mode & 0o7777) !== 0o700) {
      fs.chmodSync(quarantineRoot, 0o700);
      quarantineRootStat = fs.lstatSync(quarantineRoot);
      if ((quarantineRootStat.mode & 0o7777) !== 0o700) {
        throw Object.assign(new Error('Maintenance quarantine permissions could not be secured'), {
          code: 'BACKUP_MAINTENANCE_LOCK_UNVERIFIED'
        });
      }
    }
    const quarantineDirectory = path.join(quarantineRoot, claim.nonce);
    fs.mkdirSync(quarantineDirectory, { mode: 0o700 });
    fs.chmodSync(quarantineDirectory, 0o700);
    const quarantinePath = path.join(quarantineDirectory, 'lock.json');
    fs.renameSync(lockPath, quarantinePath);
    for (const syncDirectory of [quarantineDirectory, quarantineRoot, directory]) {
      const dirFd = fs.openSync(syncDirectory, 'r');
      try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
    }
    return { recovered: true, quarantinePath, previousOwner: first.owner };
  } finally {
    if (claimFd !== undefined) fs.closeSync(claimFd);
    if (claimStat) {
      try {
        const current = fs.lstatSync(claimPath);
        if (current.dev === claimStat.dev && current.ino === claimStat.ino) {
          fs.unlinkSync(claimPath);
          const dirFd = fs.openSync(directory, 'r');
          try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
        }
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
  }
}

function verifyRuntimeMaintenanceLock(handle, repoRoot) {
  try { return runtimeLockVerifiers.get(handle)?.(repoRoot) === true; }
  catch { return false; }
}

module.exports = {
  verifyRuntimeMaintenanceLock,
  acquireMaintenanceLock, readLock, processIdentity, inspectMaintenanceLock,
  recoverMaintenanceLock, validateLockDirectoryPath, LOCK_NAME, CLAIM_NAME, QUARANTINE_NAME,
  RECOVERY_CONFIRMATION
};
