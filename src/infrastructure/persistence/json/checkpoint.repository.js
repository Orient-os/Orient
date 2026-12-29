const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  assertUserPersistencePrincipal,
  assertRecordBelongsToPrincipal,
  assertPrincipalTenant
} = require('../../../core/security/persistence-principal');

class CheckpointRepository {
  constructor(filePath, { lockTimeoutMs = 30000 } = {}) {
    if (!filePath) throw new TypeError('filePath is required');
    if (!Number.isInteger(lockTimeoutMs) || lockTimeoutMs < 1) {
      throw new TypeError('lockTimeoutMs must be a positive integer');
    }
    this.lockTimeoutMs = lockTimeoutMs;
    this.filePath = filePath;
    this.lockPath = filePath + '.lock';
    this.ensureStorage();
  }

  ensureStorage() {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    if (!fs.existsSync(this.filePath)) fs.writeFileSync(this.filePath, '{}\n', 'utf8');
  }

  read() {
    const raw = fs.readFileSync(this.filePath, 'utf8');
    if (!raw.trim()) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Checkpoint storage root must be an object');
    }
    return parsed;
  }

  write(records) {
    const temporaryFile = this.filePath + '.tmp.' + process.pid;
    const directory = path.dirname(this.filePath);
    try {
      const fd = fs.openSync(temporaryFile, fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_WRONLY, 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify(records, null, 2) + '\n', 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(temporaryFile, this.filePath);
      const directoryFd = fs.openSync(directory, 'r');
      try { fs.fsyncSync(directoryFd); } finally { fs.closeSync(directoryFd); }
    } catch (error) {
      try { if (fs.existsSync(temporaryFile)) fs.unlinkSync(temporaryFile); } catch {}
      throw new Error('Checkpoint storage write failed: ' + error.message);
    }
  }

  withLock(operation) {
    const timeoutMs = this.lockTimeoutMs;
    const deadline = Date.now() + timeoutMs;
    const hostname = require('os').hostname();

    while (true) {
      const token = crypto.randomUUID();
      let acquiredDirectory = false;
      try {
        fs.mkdirSync(this.lockPath);
        acquiredDirectory = true;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }

      if (acquiredDirectory) {
        const ownerPath = path.join(this.lockPath, 'owner.json');
        const owner = { token, pid: process.pid, hostname, acquiredAt: new Date().toISOString() };
        try {
          fs.writeFileSync(ownerPath, JSON.stringify(owner) + '\n', {
            encoding: 'utf8', flag: 'wx', mode: 0o600
          });
        } catch (error) {
          try { fs.rmSync(this.lockPath, { recursive: true, force: true }); } catch {}
          throw error;
        }

        try {
          return operation();
        } finally {
          try {
            const currentOwner = JSON.parse(fs.readFileSync(ownerPath, 'utf8'));
            if (currentOwner.token === token) {
              fs.rmSync(this.lockPath, { recursive: true, force: true });
            }
          } catch {}
        }
      }

      let owner = null;
      try {
        owner = JSON.parse(fs.readFileSync(path.join(this.lockPath, 'owner.json'), 'utf8'));
      } catch (ownerError) {
        if (ownerError.code !== 'ENOENT' && !(ownerError instanceof SyntaxError)) throw ownerError;
      }

      let stale = false;
      if (owner && owner.hostname === hostname && Number.isInteger(owner.pid) && owner.pid > 0) {
        try {
          process.kill(owner.pid, 0);
        } catch (processError) {
          stale = processError.code === 'ESRCH';
          if (processError.code !== 'ESRCH' && processError.code !== 'EPERM') throw processError;
        }
      }

      if (stale) {
        const quarantinePath = this.lockPath + '.stale.' + crypto.randomUUID();
        try {
          fs.renameSync(this.lockPath, quarantinePath);
          let movedOwner = null;
          try { movedOwner = JSON.parse(fs.readFileSync(path.join(quarantinePath, 'owner.json'), 'utf8')); } catch {}
          if (movedOwner && movedOwner.token === owner.token &&
              movedOwner.pid === owner.pid && movedOwner.hostname === owner.hostname) {
            fs.rmSync(quarantinePath, { recursive: true, force: true });
          } else {
            try { fs.renameSync(quarantinePath, this.lockPath); } catch {}
          }
          continue;
        } catch (reclaimError) {
          if (reclaimError.code !== 'ENOENT' && reclaimError.code !== 'EEXIST') throw reclaimError;
        }
      }

      if (Date.now() >= deadline) {
        const lockError = new Error('Checkpoint storage lock timeout');
        lockError.code = 'CHECKPOINT_STORAGE_LOCK_TIMEOUT';
        throw lockError;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
  }

  digest(snapshot) {
    return crypto.createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
  }

  save(snapshot, { reason = 'step_completed', tenantId = null, persistencePrincipal } = {}) {
    const principal = assertPrincipalTenant(persistencePrincipal, tenantId);
    assertUserPersistencePrincipal(principal);
    if (!snapshot || typeof snapshot !== 'object') throw new TypeError('snapshot must be an object');
    if (!snapshot.executionId) throw new TypeError('snapshot.executionId is required');
    assertRecordBelongsToPrincipal(snapshot, principal, {
      paths: [['userId'], ['metadata', 'userId']],
      forWrite: true
    });
    if (tenantId && snapshot.tenantId !== tenantId && snapshot.metadata?.tenantId !== tenantId) {
      throw Object.assign(new Error('Checkpoint tenant mismatch'), { code: 'TENANT_CONTEXT_MISMATCH' });
    }

    return this.withLock(() => {
      const records = this.read();
      const previous = records[snapshot.executionId];
      require('../project-review-v2').guard(previous?.snapshot, snapshot);
      if (previous) {
        assertRecordBelongsToPrincipal(previous.snapshot, principal, {
          paths: [['userId'], ['metadata', 'userId']],
          forWrite: true
        });
      }
      if (previous && tenantId) {
        const previousTenantId = previous.snapshot?.tenantId || previous.snapshot?.metadata?.tenantId || (tenantId === 'local' ? 'local' : null);
        if (previousTenantId !== tenantId) throw Object.assign(new Error('Checkpoint tenant collision'), { code: 'TENANT_CONTEXT_MISMATCH' });
      }
      const sequence = Number(previous?.sequence || 0) + 1;
      const storedSnapshot = JSON.parse(JSON.stringify(snapshot));
      const checkpoint = {
        checkpointId: crypto.randomUUID(),
        executionId: snapshot.executionId,
        sequence,
        reason,
        createdAt: new Date().toISOString(),
        snapshot: storedSnapshot,
        snapshotSha256: this.digest(storedSnapshot),
        ...(previous?.resumeLease ? { resumeLease: previous.resumeLease } : {})
      };
      records[snapshot.executionId] = checkpoint;
      this.write(records);
      return JSON.parse(JSON.stringify(checkpoint));
    });
  }

  acquireResumeLease(executionId, { tenantId = null, leaseDurationMs = 30000, persistencePrincipal } = {}) {
    const principal = assertPrincipalTenant(persistencePrincipal, tenantId);
    assertUserPersistencePrincipal(principal);
    if (!executionId) throw new TypeError('executionId is required');
    if (!Number.isInteger(leaseDurationMs) || leaseDurationMs <= 0) {
      throw new TypeError('leaseDurationMs must be a positive integer');
    }

    return this.withLock(() => {
      const records = this.read();
      const checkpoint = records[executionId];
      if (!checkpoint) return null;

      const snapshot = checkpoint.snapshot || {};
      assertRecordBelongsToPrincipal(snapshot, principal, {
        paths: [['userId'], ['metadata', 'userId']],
        forWrite: true
      });
      const snapshotTenantId = snapshot.tenantId || snapshot.metadata?.tenantId || (tenantId === 'local' ? 'local' : null);
      if (tenantId && snapshotTenantId !== tenantId) return null;

      if (snapshot.status === 'needs_review' || snapshot.reviewVersion !== undefined) return null;
      const now = Date.now();
      const existing = checkpoint.resumeLease || null;
      if (existing && Number(existing.expiresAtMs) > now) {
        const error = new Error('Execution resume lease is already held');
        error.code = 'CHECKPOINT_RESUME_LEASE_HELD';
        throw error;
      }

      const lease = {
        leaseId: crypto.randomUUID(),
        acquiredAt: new Date(now).toISOString(),
        expiresAt: new Date(now + leaseDurationMs).toISOString(),
        expiresAtMs: now + leaseDurationMs
      };

      records[executionId] = {
        ...checkpoint,
        resumeLease: lease
      };
      this.write(records);

      return JSON.parse(JSON.stringify(lease));
    });
  }

  renewResumeLease(executionId, leaseId, { tenantId = null, leaseDurationMs = 30000, persistencePrincipal } = {}) {
    const principal = assertPrincipalTenant(persistencePrincipal, tenantId);
    assertUserPersistencePrincipal(principal);
    if (!executionId || !leaseId) return null;
    if (!Number.isInteger(leaseDurationMs) || leaseDurationMs <= 0) {
      throw new TypeError('leaseDurationMs must be a positive integer');
    }

    return this.withLock(() => {
      const records = this.read();
      const checkpoint = records[executionId];
      if (!checkpoint) return null;

      const snapshot = checkpoint.snapshot || {};
      assertRecordBelongsToPrincipal(snapshot, principal, {
        paths: [['userId'], ['metadata', 'userId']],
        forWrite: true
      });
      const snapshotTenantId = snapshot.tenantId || snapshot.metadata?.tenantId || (tenantId === 'local' ? 'local' : null);
      if (tenantId && snapshotTenantId !== tenantId) return null;

      const existing = checkpoint.resumeLease;
      const now = Date.now();
      if (!existing || existing.leaseId !== leaseId || Number(existing.expiresAtMs) <= now) return null;

      const lease = {
        ...existing,
        renewedAt: new Date(now).toISOString(),
        expiresAt: new Date(now + leaseDurationMs).toISOString(),
        expiresAtMs: now + leaseDurationMs
      };
      records[executionId] = { ...checkpoint, resumeLease: lease };
      this.write(records);
      return JSON.parse(JSON.stringify(lease));
    });
  }

  releaseResumeLease(executionId, leaseId, { tenantId = null, persistencePrincipal } = {}) {
    const principal = assertPrincipalTenant(persistencePrincipal, tenantId);
    assertUserPersistencePrincipal(principal);
    if (!executionId || !leaseId) return false;

    return this.withLock(() => {
      const records = this.read();
      const checkpoint = records[executionId];
      if (!checkpoint) return false;

      const snapshot = checkpoint.snapshot || {};
      assertRecordBelongsToPrincipal(snapshot, principal, {
        paths: [['userId'], ['metadata', 'userId']],
        forWrite: true
      });
      const snapshotTenantId = snapshot.tenantId || snapshot.metadata?.tenantId || (tenantId === 'local' ? 'local' : null);
      if (tenantId && snapshotTenantId !== tenantId) return false;
      if (checkpoint.resumeLease?.leaseId !== leaseId) return false;

      const { resumeLease, ...withoutLease } = checkpoint;
      records[executionId] = withoutLease;
      this.write(records);
      return true;
    });
  }

  findLatest(executionId, { verify = true, tenantId = null, persistencePrincipal, includeUnowned = false } = {}) {
    const principal = assertPrincipalTenant(persistencePrincipal, tenantId);
    assertUserPersistencePrincipal(principal);
    if (!executionId) return null;
    const checkpoint = this.read()[executionId] || null;
    if (!checkpoint) return null;
    const owner = assertRecordBelongsToPrincipal(checkpoint.snapshot, principal, {
      paths: [['userId'], ['metadata', 'userId']],
      allowUnowned: includeUnowned
    });
    if (owner !== principal.userId && !(includeUnowned && owner === null)) return null;
    if (tenantId && checkpoint.snapshot?.tenantId && checkpoint.snapshot.tenantId !== tenantId) return null;
    if (tenantId && !checkpoint.snapshot?.tenantId && checkpoint.snapshot?.metadata?.tenantId && checkpoint.snapshot.metadata.tenantId !== tenantId) return null;
    if (tenantId && !checkpoint.snapshot?.tenantId && !checkpoint.snapshot?.metadata?.tenantId && tenantId !== 'local') return null;
    if (verify && checkpoint.snapshotSha256 !== this.digest(checkpoint.snapshot)) {
      const error = new Error('Checkpoint integrity verification failed: ' + executionId);
      error.code = 'CHECKPOINT_INTEGRITY_FAILED';
      throw error;
    }
    return JSON.parse(JSON.stringify(checkpoint));
  }

  delete(executionId, { tenantId = null, persistencePrincipal } = {}) {
    const principal = assertPrincipalTenant(persistencePrincipal, tenantId);
    assertUserPersistencePrincipal(principal);
    return this.withLock(() => {
      const records = this.read();
      if (!records[executionId]) return false;
      assertRecordBelongsToPrincipal(records[executionId].snapshot, principal, {
        paths: [['userId'], ['metadata', 'userId']],
        forWrite: true
      });
      if (tenantId && records[executionId].snapshot?.tenantId !== tenantId && records[executionId].snapshot?.metadata?.tenantId !== tenantId) return false;
      delete records[executionId];
      this.write(records);
      return true;
    });
  }

  clear({ persistencePrincipal } = {}) {
    assertUserPersistencePrincipal(persistencePrincipal);
    throw Object.assign(new Error('Bulk clear is not supported for user-scoped JSON checkpoints'), {
      code: 'PERSISTENCE_USER_SCOPE_REQUIRED'
    });
  }

  count({ persistencePrincipal, includeUnowned = false } = {}) {
    const principal = assertUserPersistencePrincipal(persistencePrincipal);
    return Object.values(this.read()).filter(checkpoint => {
      const owner = assertRecordBelongsToPrincipal(checkpoint.snapshot, principal, {
        paths: [['userId'], ['metadata', 'userId']],
        allowUnowned: includeUnowned
      });
      return owner === principal.userId || (includeUnowned && owner === null);
    }).length;
  }
}

module.exports = CheckpointRepository;
