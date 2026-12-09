const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');

const MAX_JOURNAL_BYTES = 1024 * 1024;

function syncDirectory(directory) {
  let fd;
  try {
    fd = fs.openSync(directory, 'r');
    fs.fsyncSync(fd);
  } catch (error) {
    if (!['EINVAL', 'ENOTSUP', 'EPERM', 'EISDIR'].includes(error.code)) throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function atomicWrite(filePath, content) {
  const directory = path.dirname(filePath);
  fs.mkdirSync(directory, { recursive: true });
  const temporary = `${filePath}.txn.${process.pid}.${crypto.randomUUID()}`;
  let fd;
  try {
    fd = fs.openSync(temporary, 'wx', 0o600);
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(temporary, filePath);
    syncDirectory(directory);
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
    try { fs.unlinkSync(temporary); } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
}

/**
 * Crash-recovery coordinator for the JSON memory + audit pair.
 * Prepared before-images are rolled back on startup; committed journals are
 * finalized. This is deliberately synchronous so one Node event loop cannot
 * interleave service mutations. The lock prevents concurrent process writers.
 */
class MemoryTransactionCoordinator {
  constructor({ memoryFile, auditFile, journalFile, lockTimeoutMs = 30000 }) {
    if (!memoryFile || !auditFile || !journalFile) {
      throw new TypeError('memoryFile, auditFile and journalFile are required');
    }
    this.files = [path.resolve(memoryFile), path.resolve(auditFile)];
    this.journalFile = path.resolve(journalFile);
    this.lockFile = `${this.journalFile}.lock`;
    this.lockTimeoutMs = lockTimeoutMs;
    fs.mkdirSync(path.dirname(this.journalFile), { recursive: true });
  }

  readJournal({ maxBytes = MAX_JOURNAL_BYTES } = {}) {
    let descriptor;
    try {
      descriptor = fs.openSync(this.journalFile,
        fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      const corrupt = new Error('Memory transaction journal cannot be opened safely; refusing recovery');
      corrupt.code = 'MEMORY_TRANSACTION_JOURNAL_CORRUPT';
      corrupt.cause = error;
      throw corrupt;
    }
    try {
      const stat = fs.fstatSync(descriptor);
      if (!stat.isFile() || stat.nlink !== 1 ||
          (typeof process.getuid === 'function' && stat.uid !== process.getuid())) {
        const unsafe = new Error('Memory transaction journal failed file type or ownership verification');
        unsafe.code = 'MEMORY_TRANSACTION_JOURNAL_CORRUPT';
        throw unsafe;
      }
      if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || stat.size > maxBytes) {
        const oversized = new Error('Memory transaction journal exceeds the permitted read limit. Preserve a full copy of the data directory and use orient-data memory-journal recover --confirm-recovery RECOVER-ORIENT-MEMORY-JOURNAL --reason "..." for explicit recovery.');
        oversized.code = 'MEMORY_TRANSACTION_JOURNAL_TOO_LARGE';
        throw oversized;
      }
      const bytes = fs.readFileSync(descriptor);
      const after = fs.fstatSync(descriptor);
      const pathStat = fs.lstatSync(this.journalFile);
      if (after.dev !== stat.dev || after.ino !== stat.ino || after.size !== stat.size ||
          after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs ||
          bytes.length !== stat.size || pathStat.dev !== stat.dev || pathStat.ino !== stat.ino ||
          pathStat.size !== stat.size || pathStat.mtimeMs !== stat.mtimeMs ||
          pathStat.ctimeMs !== stat.ctimeMs) {
        const changed = new Error('Memory transaction journal changed while it was being read');
        changed.code = 'MEMORY_TRANSACTION_JOURNAL_CHANGED';
        throw changed;
      }
      const journal = JSON.parse(bytes.toString('utf8'));
      const commonValid = journal && typeof journal === 'object' && !Array.isArray(journal) &&
        ['prepared', 'committed', 'recovered'].includes(journal.phase) &&
        Array.isArray(journal.snapshots) && journal.snapshots.length === this.files.length;
      const v1Valid = journal.version === 1 && ['prepared', 'committed'].includes(journal.phase) &&
        journal.snapshots.every((item, index) => item && item.path === this.files[index] &&
          typeof item.exists === 'boolean' && (!item.exists || typeof item.content === 'string'));
      const v2Valid = journal.version === 2 &&
        journal.snapshots.every((item, index) => item && item.path === this.files[index] &&
          typeof item.exists === 'boolean' && Number.isSafeInteger(item.bytes) && item.bytes >= 0 &&
          typeof item.sha256 === 'string' && /^[a-f0-9]{64}$/.test(item.sha256) &&
          typeof item.preimageFile === 'string' && (item.exists || item.bytes === 0));
      if (!commonValid || (!v1Valid && !v2Valid)) throw new Error('journal schema or target paths are invalid');
      return journal;
    } catch (error) {
      if (error.code === 'ENOENT') {
        const changed = new Error('Memory transaction journal disappeared while it was being read');
        changed.code = 'MEMORY_TRANSACTION_JOURNAL_CHANGED';
        throw changed;
      }
      if (['MEMORY_TRANSACTION_JOURNAL_TOO_LARGE', 'MEMORY_TRANSACTION_JOURNAL_CHANGED'].includes(error.code)) throw error;
      const corrupt = new Error(`Memory transaction journal is unreadable; refusing startup: ${error.message}`);
      corrupt.code = 'MEMORY_TRANSACTION_JOURNAL_CORRUPT';
      corrupt.cause = error;
      throw corrupt;
    } finally { fs.closeSync(descriptor); }
  }

  cleanupOrphanPreimages() {
    const directory = path.dirname(this.journalFile);
    const journalName = path.basename(this.journalFile);
    const preimagePrefix = journalName + '.before.';
    const journalTemporaryPrefix = journalName + '.txn.';
    const isGeneratedTemporary = suffix => {
      const parts = suffix.split('.');
      return parts.length === 2 && /^[0-9]+$/.test(parts[0]) &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(parts[1]);
    };
    const isRecognizedPreimage = name => {
      if (!name.startsWith(preimagePrefix)) return false;
      const suffix = name.slice(preimagePrefix.length);
      if (suffix === '0' || suffix === '1') return true;
      const parts = suffix.split('.');
      return parts.length === 4 && (parts[0] === '0' || parts[0] === '1') &&
        parts[1] === 'txn' && /^[0-9]+$/.test(parts[2]) &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(parts[3]);
    };
    const unsafe = (code, detail, artifactPath) => {
      const error = new Error(
        'An orphaned memory transaction artifact is unsafe (' + detail + '): ' +
        artifactPath + '. Preserve a complete copy of the data directory and inspect it before taking recovery action.'
      );
      error.code = code;
      throw error;
    };

    // Directory hardening is intentionally conditional: ordinary memory
    // access must not fail because the data directory has restrictive or
    // permissive modes when there are no orphan artifacts to inspect.
    const names = fs.readdirSync(directory);
    const candidates = [];
    for (const name of names) {
      const filePath = path.join(directory, name);
      if (name.startsWith(preimagePrefix)) {
        if (!isRecognizedPreimage(name)) {
          unsafe('MEMORY_TRANSACTION_ORPHAN_PREIMAGE_UNSAFE',
            'unrecognized before-image-prefixed filename', filePath);
        }
        candidates.push({
          name, filePath, errorCode: 'MEMORY_TRANSACTION_ORPHAN_PREIMAGE_UNSAFE'
        });
      } else if (name.startsWith(journalTemporaryPrefix)) {
        if (!isGeneratedTemporary(name.slice(journalTemporaryPrefix.length))) {
          unsafe('MEMORY_TRANSACTION_JOURNAL_TEMP_UNSAFE',
            'unrecognized journal temporary filename', filePath);
        }
        candidates.push({
          name, filePath, errorCode: 'MEMORY_TRANSACTION_JOURNAL_TEMP_UNSAFE'
        });
      }
    }
    if (candidates.length === 0) return;

    const directoryErrorCode = candidates[0].errorCode;
    let directoryStat;
    try { directoryStat = fs.lstatSync(directory); }
    catch (error) {
      unsafe(directoryErrorCode, 'artifact directory cannot be inspected: ' + error.code, directory);
    }
    if (!directoryStat.isDirectory() ||
        (typeof process.getuid === 'function' && directoryStat.uid !== process.getuid()) ||
        (process.platform !== 'win32' && (directoryStat.mode & 0o022) !== 0)) {
      unsafe(directoryErrorCode,
        'artifact directory type, ownership, or write permissions are unsafe', directory);
    }

    const currentDirectoryStat = fs.lstatSync(directory);
    if (currentDirectoryStat.dev !== directoryStat.dev || currentDirectoryStat.ino !== directoryStat.ino) {
      unsafe(directoryErrorCode, 'artifact directory identity changed during inspection', directory);
    }

    const opened = [];
    try {
      for (const candidate of candidates) {
        let descriptor;
        try {
          descriptor = fs.openSync(candidate.filePath,
            fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
        } catch (error) {
          if (error.code === 'ENOENT') continue;
          unsafe(candidate.errorCode,
            'artifact could not be opened without following links: ' + error.code,
            candidate.filePath);
        }
        try {
          const stat = fs.fstatSync(descriptor);
          const pathStat = fs.lstatSync(candidate.filePath);
          if (!stat.isFile() || stat.nlink !== 1 ||
              (typeof process.getuid === 'function' && stat.uid !== process.getuid()) ||
              (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) ||
              pathStat.dev !== stat.dev || pathStat.ino !== stat.ino) {
            unsafe(candidate.errorCode,
              'artifact type, ownership, permissions, link count, or identity did not match',
              candidate.filePath);
          }
          opened.push({
            filePath: candidate.filePath, descriptor,
            dev: stat.dev, ino: stat.ino, errorCode: candidate.errorCode
          });
        } catch (error) {
          fs.closeSync(descriptor);
          throw error;
        }
      }

      // Validate every descriptor and path identity before the first unlink.
      for (const item of opened) {
        let current;
        try { current = fs.lstatSync(item.filePath); }
        catch (error) {
          unsafe(item.errorCode, 'artifact path changed before cleanup: ' + error.code, item.filePath);
        }
        if (!current.isFile() || current.dev !== item.dev || current.ino !== item.ino) {
          unsafe(item.errorCode, 'artifact path identity changed before cleanup', item.filePath);
        }
      }

      for (const item of opened) {
        const latestDirectoryStat = fs.lstatSync(directory);
        if (!latestDirectoryStat.isDirectory() ||
            latestDirectoryStat.dev !== directoryStat.dev ||
            latestDirectoryStat.ino !== directoryStat.ino) {
          unsafe(item.errorCode, 'artifact directory identity changed during cleanup', directory);
        }
        let current;
        try { current = fs.lstatSync(item.filePath); }
        catch (error) {
          unsafe(item.errorCode, 'artifact path changed during cleanup: ' + error.code, item.filePath);
        }
        if (!current.isFile() || current.dev !== item.dev || current.ino !== item.ino) {
          unsafe(item.errorCode, 'artifact path identity changed during cleanup', item.filePath);
        }
        fs.unlinkSync(item.filePath);
        syncDirectory(directory);
      }
    } finally {
      for (const item of opened) fs.closeSync(item.descriptor);
    }
  }

  readPreimage(snapshot, index) {
    const expectedPath = `${this.journalFile}.before.${index}`;
    const invalid = detail => {
      const error = new Error('A memory transaction pre-image is invalid (' + detail + '). Preserve a complete copy of the data directory and run orient-data restore inspect --json before attempting recovery; no memory or audit files were changed.');
      error.code = 'MEMORY_TRANSACTION_JOURNAL_PREIMAGE_INVALID';
      throw error;
    };
    if (snapshot.preimageFile !== expectedPath) invalid('unexpected pre-image path');
    let descriptor;
    try {
      descriptor = fs.openSync(expectedPath,
        fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    } catch (error) { invalid('pre-image could not be opened safely: ' + error.code); }
    try {
      const stat = fs.fstatSync(descriptor);
      if (!stat.isFile() || stat.nlink !== 1 ||
          (typeof process.getuid === 'function' && stat.uid !== process.getuid()) ||
          stat.size !== snapshot.bytes) invalid('pre-image type, link count, owner, or size did not match the journal');
      const bytes = fs.readFileSync(descriptor);
      const after = fs.fstatSync(descriptor);
      const pathStat = fs.lstatSync(expectedPath);
      if (after.dev !== stat.dev || after.ino !== stat.ino || after.size !== stat.size ||
          after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs ||
          bytes.length !== snapshot.bytes || pathStat.dev !== stat.dev || pathStat.ino !== stat.ino ||
          pathStat.size !== stat.size || pathStat.mtimeMs !== stat.mtimeMs ||
          pathStat.ctimeMs !== stat.ctimeMs ||
          crypto.createHash('sha256').update(bytes).digest('hex') !== snapshot.sha256) {
        invalid('pre-image changed or its SHA-256 did not match');
      }
      return bytes;
    } catch (error) {
      if (error.code === 'MEMORY_TRANSACTION_JOURNAL_PREIMAGE_INVALID') throw error;
      invalid('pre-image verification failed: ' + error.code);
    } finally { fs.closeSync(descriptor); }
  }

  cleanupPreimages(journal) {
    for (let index = 0; index < journal.snapshots.length; index += 1) {
      const expectedPath = `${this.journalFile}.before.${index}`;
      if (journal.snapshots[index].preimageFile !== expectedPath) {
        const error = new Error('A memory transaction pre-image is invalid. Preserve a complete copy of the data directory and run orient-data restore inspect --json; no memory or audit files were changed.');
        error.code = 'MEMORY_TRANSACTION_JOURNAL_PREIMAGE_INVALID';
        throw error;
      }
      let descriptor;
      try {
        descriptor = fs.openSync(expectedPath,
          fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
      } catch (error) {
        if (error.code === 'ENOENT') continue;
        const invalid = new Error('A memory transaction pre-image is invalid. Preserve a complete copy of the data directory and run orient-data restore inspect --json; no memory or audit files were changed.');
        invalid.code = 'MEMORY_TRANSACTION_JOURNAL_PREIMAGE_INVALID';
        throw invalid;
      }
      try {
        const stat = fs.fstatSync(descriptor), pathStat = fs.lstatSync(expectedPath);
        if (!stat.isFile() || stat.nlink !== 1 ||
            (typeof process.getuid === 'function' && stat.uid !== process.getuid()) ||
            pathStat.dev !== stat.dev || pathStat.ino !== stat.ino) {
          const invalid = new Error('A memory transaction pre-image is invalid. Preserve a complete copy of the data directory and run orient-data restore inspect --json; no memory or audit files were changed.');
          invalid.code = 'MEMORY_TRANSACTION_JOURNAL_PREIMAGE_INVALID';
          throw invalid;
        }
      } finally { fs.closeSync(descriptor); }
      fs.unlinkSync(expectedPath);
      syncDirectory(path.dirname(expectedPath));
    }
  }

  _recoverUnlocked({ maxJournalBytes = MAX_JOURNAL_BYTES } = {}) {
    const journal = this.readJournal({ maxBytes: maxJournalBytes });
    if (!journal) {
      this.cleanupOrphanPreimages();
      return { recovered: false, phase: null };
    }
    const originalPhase = journal.phase;
    if (journal.version === 1 && journal.phase === 'prepared') {
      for (const snapshot of journal.snapshots) {
        if (snapshot.exists) atomicWrite(snapshot.path, snapshot.content);
        else {
          try { fs.unlinkSync(snapshot.path); syncDirectory(path.dirname(snapshot.path)); }
          catch (error) { if (error.code !== 'ENOENT') throw error; }
        }
      }
    } else if (journal.version === 2 && journal.phase === 'prepared') {
      const beforeImages = journal.snapshots.map((snapshot, index) => this.readPreimage(snapshot, index));
      for (let index = 0; index < journal.snapshots.length; index += 1) {
        const snapshot = journal.snapshots[index];
        if (snapshot.exists) atomicWrite(snapshot.path, beforeImages[index]);
        else {
          try { fs.unlinkSync(snapshot.path); syncDirectory(path.dirname(snapshot.path)); }
          catch (error) { if (error.code !== 'ENOENT') throw error; }
        }
      }
      journal.phase = 'recovered';
      this.writeJournal(journal);
    }
    if (journal.version === 2) this.cleanupPreimages(journal);
    fs.unlinkSync(this.journalFile);
    syncDirectory(path.dirname(this.journalFile));
    return { recovered: true, phase: originalPhase };
  }

  // Startup recovery must participate in the same inter-process lock as writes;
  // otherwise a second process could roll back a transaction that is still live.
  recover({ maxJournalBytes = MAX_JOURNAL_BYTES } = {}) {
    const owner = this.acquireLock();
    try {
      return this._recoverUnlocked({ maxJournalBytes });
    } finally {
      this.releaseLock(owner);
    }
  }

  quarantineStaleLock(expectedStat, isStale) {
    // Only one process may inspect and quarantine a stale lock at a time.
    // The recovery directory is itself acquired atomically with mkdir.
    const recoveryLock = `${this.lockFile}.recovery`;
    try {
      fs.mkdirSync(recoveryLock, { mode: 0o700 });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;

      // Never delete or rename an abandoned recovery directory automatically:
      // another process could have created a replacement after any lstat check.
      // Surface a distinct fail-closed error once the marker is old enough to
      // warrant operator inspection; this is diagnostic, not proof of ownership.
      let recoveryStat;
      try {
        recoveryStat = fs.lstatSync(recoveryLock);
      } catch (statError) {
        if (statError.code === 'ENOENT') return false;
        throw statError;
      }
      if (Date.now() - recoveryStat.mtimeMs > this.lockTimeoutMs) {
        const abandoned = new Error(
          'Memory transaction recovery marker is old; refusing unsafe automatic cleanup. Verify no recovery process is active before removing it.'
        );
        abandoned.code = 'MEMORY_TRANSACTION_RECOVERY_LOCK_ABANDONED';
        throw abandoned;
      }
      return false;
    }

    try {
      let currentStat;
      try { currentStat = fs.lstatSync(this.lockFile); } catch (error) {
        if (error.code === 'ENOENT') return true;
        throw error;
      }
      if (currentStat.dev !== expectedStat.dev || currentStat.ino !== expectedStat.ino ||
          !isStale(currentStat)) return false;

      const quarantine = `${this.lockFile}.stale.${crypto.randomUUID()}`;
      // Stale-lock removals are serialized by recoveryLock, so another
      // recovery contender cannot replace the path between validation and rename.
      fs.renameSync(this.lockFile, quarantine);
      try { fs.unlinkSync(quarantine); } catch {}
      return true;
    } finally {
      try { fs.rmdirSync(recoveryLock); } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
  }

  acquireLock() {
    const owner = {
      token: crypto.randomUUID(), pid: process.pid, hostname: os.hostname(),
      acquiredAt: new Date().toISOString()
    };
    let createdLockIdentity = null;
    try {
      const fd = fs.openSync(this.lockFile, 'wx', 0o600);
      try {
        const stat = fs.fstatSync(fd);
        createdLockIdentity = { dev: stat.dev, ino: stat.ino };
        fs.writeFileSync(fd, JSON.stringify(owner) + '\n', 'utf8');
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
      syncDirectory(path.dirname(this.lockFile));
      return owner;
    } catch (error) {
      // Clean up only the inode created here if initialization or directory
      // sync fails; never leave an unusable lock or unlink a replacement.
      if (createdLockIdentity) {
        try {
          const current = fs.lstatSync(this.lockFile);
          if (current.dev === createdLockIdentity.dev && current.ino === createdLockIdentity.ino) {
            fs.unlinkSync(this.lockFile);
            syncDirectory(path.dirname(this.lockFile));
          }
        } catch (cleanupError) {
          if (!['ENOENT', 'EINVAL', 'ENOTSUP', 'EPERM', 'EISDIR'].includes(cleanupError.code)) {
            error.cleanupError = cleanupError;
          }
        }
      }
      if (error.code !== 'EEXIST') throw error;
      let current;
      let lockStat;
      try {
        current = JSON.parse(fs.readFileSync(this.lockFile, 'utf8'));
      } catch {
        // A process can die after exclusive creation but before its owner record
        // reaches disk. Serialize stale reclamation to prevent competing
        // recoverers from renaming one another's replacement lock.
        try { lockStat = fs.lstatSync(this.lockFile); } catch (statError) {
          if (statError.code === 'ENOENT') return this.acquireLock();
          throw statError;
        }
        if (Date.now() - lockStat.mtimeMs > this.lockTimeoutMs) {
          // A malformed lock may belong to an initializer that was paused after
          // O_EXCL creation but before writing its owner record. Age alone cannot
          // prove that process is dead, so never reclaim this lock automatically.
          const abandoned = new Error(
            'Memory transaction lock is old and has no valid owner record; refusing unsafe automatic reclamation.'
          );
          abandoned.code = 'MEMORY_TRANSACTION_MALFORMED_LOCK_ABANDONED';
          throw abandoned;
        }
      }
      if (current && current.hostname === os.hostname() &&
          Number.isInteger(current.pid) && current.pid > 0) {
        let alive = true;
        try { process.kill(current.pid, 0); } catch (probeError) {
          if (probeError.code === 'ESRCH') alive = false;
          else if (probeError.code !== 'EPERM') throw probeError;
        }
        if (!alive) {
          try { lockStat = fs.lstatSync(this.lockFile); } catch (statError) {
            if (statError.code === 'ENOENT') return this.acquireLock();
            throw statError;
          }
          const deadOwnerIsStale = () => {
            let latest;
            try { latest = JSON.parse(fs.readFileSync(this.lockFile, 'utf8')); } catch { return false; }
            if (latest.token !== current.token || latest.pid !== current.pid ||
                latest.hostname !== current.hostname) return false;
            try { process.kill(latest.pid, 0); return false; } catch (probeError) {
              return probeError.code === 'ESRCH';
            }
          };
          if (this.quarantineStaleLock(lockStat, deadOwnerIsStale)) {
            return this.acquireLock();
          }
        }
      }
      const busy = new Error('Memory transaction lock is held by another process; refusing concurrent mutation');
      busy.code = 'MEMORY_TRANSACTION_LOCKED';
      throw busy;
    }
  }

  acquireRecoveryGate({ wait = false } = {}) {
    const recoveryLock = `${this.lockFile}.recovery`;
    const deadline = Date.now() + this.lockTimeoutMs;
    while (true) {
      try {
        fs.mkdirSync(recoveryLock, { mode: 0o700 });
        return true;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }

      let recoveryStat;
      try {
        recoveryStat = fs.lstatSync(recoveryLock);
      } catch (error) {
        if (error.code === 'ENOENT') continue;
        throw error;
      }
      if (Date.now() - recoveryStat.mtimeMs > this.lockTimeoutMs) {
        const abandoned = new Error(
          'Memory transaction recovery marker is old; refusing unsafe automatic cleanup. Verify no recovery process is active before removing it.'
        );
        abandoned.code = 'MEMORY_TRANSACTION_RECOVERY_LOCK_ABANDONED';
        throw abandoned;
      }
      if (!wait) return false;
      if (Date.now() >= deadline) {
        const busy = new Error('Memory transaction recovery is in progress; refusing concurrent lock release');
        busy.code = 'MEMORY_TRANSACTION_LOCKED';
        throw busy;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }

  releaseRecoveryGate() {
    try {
      fs.rmdirSync(`${this.lockFile}.recovery`);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }

  releaseLock(owner) {
    // Reclamation and release must serialize on the same gate. Otherwise a
    // reclaimer can validate a stale inode, a releaser can unlink it, and a
    // new owner can create a replacement at the path before the reclaimer's
    // rename; rename would then move the replacement rather than the inode
    // that was validated.
    this.acquireRecoveryGate({ wait: true });
    try {
      let current;
      try { current = JSON.parse(fs.readFileSync(this.lockFile, 'utf8')); } catch (error) {
        if (error.code === 'ENOENT') return;
        throw error;
      }
      if (!current || current.token !== owner.token) {
        const error = new Error('Memory transaction lock ownership changed');
        error.code = 'MEMORY_TRANSACTION_LOCK_OWNERSHIP_LOST';
        throw error;
      }
      fs.unlinkSync(this.lockFile);
      syncDirectory(path.dirname(this.lockFile));
    } finally {
      this.releaseRecoveryGate();
    }
  }

  writeJournal(journal) {
    const bytes = Buffer.from(JSON.stringify(journal, null, 2) + '\n', 'utf8');
    if (bytes.length > MAX_JOURNAL_BYTES) {
      const oversized = new Error('Memory transaction journal exceeds the startup recovery limit');
      oversized.code = 'MEMORY_TRANSACTION_JOURNAL_TOO_LARGE';
      throw oversized;
    }
    atomicWrite(this.journalFile, bytes);
  }

  read(operation) {
    if (typeof operation !== 'function') throw new TypeError('operation must be a function');
    const deadline = Date.now() + this.lockTimeoutMs;
    let owner;
    while (!owner) {
      try {
        owner = this.acquireLock();
      } catch (error) {
        if (error.code !== 'MEMORY_TRANSACTION_LOCKED' || Date.now() >= deadline) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    }
    try {
      // Readers must not observe the memory/audit pair between its writes.
      // Recover any abandoned prepared journal while holding the same lock.
      this._recoverUnlocked();
      return operation();
    } finally {
      this.releaseLock(owner);
    }
  }

  // Reconciliation must not wait behind a live mutation: while the writer
  // holds the lock, its memory/audit pair is intentionally incomplete. Return
  // an explicit unavailable snapshot so callers can fail closed as unknown.
  tryRead(operation) {
    if (typeof operation !== 'function') throw new TypeError('operation must be a function');
    let owner;
    try {
      owner = this.acquireLock();
    } catch (error) {
      if (error.code === 'MEMORY_TRANSACTION_LOCKED') return { acquired: false };
      throw error;
    }
    try {
      this._recoverUnlocked();
      return { acquired: true, value: operation() };
    } finally {
      this.releaseLock(owner);
    }
  }

  run(operation) {
    if (typeof operation !== 'function') throw new TypeError('operation must be a function');
    const owner = this.acquireLock();
    try {
      this._recoverUnlocked();
      const snapshots = this.files.map((filePath, index) => {
        let content, exists = true;
        try { content = fs.readFileSync(filePath); }
        catch (error) {
          if (error.code !== 'ENOENT') throw error;
          exists = false;
          content = Buffer.alloc(0);
        }
        const preimageFile = `${this.journalFile}.before.${index}`;
        atomicWrite(preimageFile, content);
        return {
          path: filePath, exists, bytes: content.length,
          sha256: crypto.createHash('sha256').update(content).digest('hex'),
          preimageFile
        };
      });
      const journal = {
        version: 2, id: crypto.randomUUID(), phase: 'prepared',
        createdAt: new Date().toISOString(), snapshots
      };
      this.writeJournal(journal);

      let result;
      try {
        result = operation();
      } catch (operationError) {
        try { this._recoverUnlocked(); }
        catch (recoveryError) {
          const fatal = new Error('Memory transaction failed and rollback recovery is incomplete');
          fatal.code = 'MEMORY_TRANSACTION_RECOVERY_FAILED';
          fatal.cause = operationError;
          fatal.recoveryError = recoveryError;
          throw fatal;
        }
        throw operationError;
      }

      journal.phase = 'committed';
      journal.committedAt = new Date().toISOString();
      this.writeJournal(journal);
      this._recoverUnlocked();
      return result;
    } finally {
      this.releaseLock(owner);
    }
  }
}

MemoryTransactionCoordinator.MAX_JOURNAL_BYTES = MAX_JOURNAL_BYTES;

module.exports = MemoryTransactionCoordinator;
