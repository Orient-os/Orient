'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');

function hashEvent(previousHash, event) {
  return createHash('sha256')
    .update(previousHash || '')
    .update('\n')
    .update(JSON.stringify(event))
    .digest('hex');
}

function integrityFailure() {
  return Object.assign(new Error('Access audit integrity check failed'), {
    code: 'ACCESS_AUDIT_INTEGRITY_FAILED'
  });
}

function capacityFailure() {
  return Object.assign(new Error('Access audit event exceeds the configured file limit'), {
    code: 'ACCESS_AUDIT_EVENT_TOO_LARGE'
  });
}

function boundary(times, value, inclusive = false) {
  let low = 0;
  let high = times.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (times[middle] < value || (inclusive && times[middle] === value)) low = middle + 1;
    else high = middle;
  }
  return low;
}

function activityKind(event) {
  if (event.eventType === 'server_error') return 'serverErrors';
  if (event.eventType !== 'authentication') return null;
  if (event.outcome === 'user_login_success' || event.outcome === 'owner_login_success') return 'successfulLogins';
  if (event.outcome === 'user_login_failed' || event.outcome === 'owner_login_failed') return 'failedLogins';
  return null;
}

class JsonAccessAuditRepository {
  #activityIndex = null;

  constructor(filePath, { maxFileBytes = 5 * 1024 * 1024, maxArchives = 3 } = {}) {
    if (!filePath || typeof filePath !== 'string') {
      throw new TypeError('filePath is required');
    }
    if (!Number.isInteger(maxFileBytes) || maxFileBytes < 1024) {
      throw new RangeError('maxFileBytes must be an integer of at least 1024');
    }
    if (!Number.isInteger(maxArchives) || maxArchives < 1 || maxArchives > 20) {
      throw new RangeError('maxArchives must be an integer from 1 to 20');
    }
    this.filePath = path.resolve(filePath);
    this.maxFileBytes = maxFileBytes;
    this.maxArchives = maxArchives;
    this.queue = Promise.resolve();
    this.previousHash = null;
    this.initialized = false;
  }

  async listLogPaths() {
    const archives = [];
    for (let index = this.maxArchives; index >= 1; index -= 1) {
      const archivePath = this.filePath + '.' + index;
      try {
        await fs.access(archivePath);
        archives.push(archivePath);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    return { paths: [...archives, this.filePath], hasArchives: archives.length > 0 };
  }

  async readVerifiedRecords() {
    const { paths, hasArchives } = await this.listLogPaths();
    const records = [];
    let expectedPreviousHash = null;
    let firstRecord = true;
    let lastHash = null;

    for (const filePath of paths) {
      let contents;
      try {
        contents = await fs.readFile(filePath, 'utf8');
      } catch (error) {
        if (error.code === 'ENOENT') continue;
        throw error;
      }

      for (const line of contents.split('\n').filter(Boolean)) {
        let record;
        try {
          record = JSON.parse(line);
        } catch (_) {
          throw integrityFailure();
        }
        const { integrity, ...event } = record;

        // Retention may have removed older segments. The first retained record
        // becomes the explicit trust anchor; all retained links are still checked.
        if (firstRecord && hasArchives) {
          expectedPreviousHash = integrity?.previousHash ?? null;
        }

        const expectedHash = hashEvent(expectedPreviousHash, event);
        if (
          integrity?.algorithm !== 'sha256-chain-v1' ||
          integrity.previousHash !== expectedPreviousHash ||
          integrity.hash !== expectedHash
        ) {
          throw integrityFailure();
        }

        expectedPreviousHash = expectedHash;
        lastHash = expectedHash;
        records.push({ event, hash: expectedHash });
        firstRecord = false;
      }
    }

    return { records, lastHash };
  }

  async initialize() {
    if (this.initialized) return;
    await fs.mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    try {
      await fs.chmod(path.dirname(this.filePath), 0o700);
    } catch (_) {
      // Some filesystems do not support POSIX modes; deployment permissions still require review.
    }

    const verified = await this.readVerifiedRecords();
    this.previousHash = verified.lastHash;
    this.initialized = true;
  }

  async rotateIfNeeded(incomingBytes) {
    if (incomingBytes > this.maxFileBytes) throw capacityFailure();

    let stats;
    try {
      stats = await fs.stat(this.filePath);
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    if (stats.size === 0 || stats.size + incomingBytes <= this.maxFileBytes) return;

    await fs.rm(this.filePath + '.' + this.maxArchives, { force: true });
    for (let index = this.maxArchives; index >= 2; index -= 1) {
      try {
        await fs.rename(this.filePath + '.' + (index - 1), this.filePath + '.' + index);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
    }
    await fs.rename(this.filePath, this.filePath + '.1');
    return true;
  }

  recordAuthenticationOutcome(outcome, timestamp = Date.now()) {
    if (!['user_login_success','user_login_failed','owner_login_success','owner_login_failed'].includes(outcome)) return Promise.reject(new TypeError('Invalid authentication outcome'));
    if (!Number.isFinite(timestamp)) return Promise.reject(new TypeError('Invalid activity timestamp'));
    return this.record({ schemaVersion:1, eventId:require('node:crypto').randomUUID(), eventType:'authentication', outcome, timestamp:new Date(timestamp).toISOString() });
  }

  recordServerError(timestamp = Date.now()) {
    if (!Number.isFinite(timestamp)) return Promise.reject(new TypeError('Invalid activity timestamp'));
    return this.record({ schemaVersion:1, eventId:require('node:crypto').randomUUID(), eventType:'server_error', timestamp:new Date(timestamp).toISOString() });
  }

  async #stamp(filePath) {
    try {
      const stat = await fs.lstat(filePath, { bigint: true });
      return [stat.dev, stat.ino, stat.mode, stat.nlink, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return null;
    }
  }

  #stamps() {
    const paths = [this.filePath];
    for (let index = 1; index <= this.maxArchives; index++) paths.push(this.filePath + '.' + index);
    return Promise.all(paths.map(filePath => this.#stamp(filePath)));
  }

  #indexMatches(stamps) {
    return this.#activityIndex && stamps.every((stamp, index) => stamp === this.#activityIndex.stamps[index]);
  }

  getMetricsSnapshot({ since, until } = {}) {
    const operation = this.queue.then(async () => {
      const start = typeof since === 'string' ? Date.parse(since) : NaN;
      const end = typeof until === 'string' ? Date.parse(until) : NaN;
      if (!Number.isFinite(start) || !Number.isFinite(end) || start > end) throw new TypeError('Valid activity window required');

      const stamps = await this.#stamps();
      if (!this.#indexMatches(stamps)) {
        this.#activityIndex = null;
        const { records, lastHash } = await this.readVerifiedRecords().catch(error => {
          this.initialized = false;
          throw error;
        });
        const times = { successfulLogins: [], failedLogins: [], serverErrors: [] };
        for (const { event } of records) {
          const kind = activityKind(event);
          const time = Date.parse(event.timestamp);
          if (kind && Number.isFinite(time)) times[kind].push(time);
        }
        for (const list of Object.values(times)) list.sort((left, right) => left - right);
        this.previousHash = lastHash;
        this.#activityIndex = { times, stamps };
      }

      return Object.fromEntries(Object.entries(this.#activityIndex.times).map(([kind, times]) => [
        kind, boundary(times, end, true) - boundary(times, start)
      ]));
    });
    this.queue = operation.catch(() => {});
    return operation;
  }

  async listRecent(limit = 100) {
    const boundedLimit = Number.isInteger(limit) ? Math.max(1, Math.min(limit, 200)) : 100;
    await this.queue;
    await this.initialize();
    const { records } = await this.readVerifiedRecords();
    return records.slice(-boundedLimit).reverse().map(({ event }) => {
      if (event.eventType === 'authentication') {
        return {
          eventId: event.eventId,
          timestamp: event.timestamp,
          route: '/authentication',
          method: 'AUTH',
          statusCode: 0,
          durationMs: 0,
          authenticationOutcome: event.outcome
        };
      }
      if (event.eventType === 'server_error') {
        return {
          eventId: event.eventId,
          timestamp: event.timestamp,
          route: '/server-error',
          method: 'SERVER',
          statusCode: 500,
          durationMs: 0,
          authenticationOutcome: 'not_evaluated'
        };
      }
      return {
        eventId: event.eventId,
        requestId: event.requestId,
        timestamp: event.timestamp,
        sourceIp: event.sourceIp,
        method: event.method,
        route: event.route,
        statusCode: event.statusCode,
        userAgent: event.userAgent,
        durationMs: event.durationMs,
        authenticationOutcome: event.authenticationOutcome
      };
    });
  }

  record(event) {
    const operation = this.queue.then(async () => {
      if (this.#activityIndex && !this.#indexMatches(await this.#stamps())) {
        this.#activityIndex = null;
        this.initialized = false;
      }
      await this.initialize();
      const previousHash = this.previousHash;
      const hash = hashEvent(previousHash, event);
      const line = JSON.stringify({
        ...event,
        integrity: { algorithm: 'sha256-chain-v1', previousHash, hash }
      }) + '\n';
      const index = this.#activityIndex;
      this.#activityIndex = null;
      const rotated = await this.rotateIfNeeded(Buffer.byteLength(line, 'utf8'));
      await fs.appendFile(this.filePath, line, { encoding: 'utf8', mode: 0o600, flag: 'a' });
      try {
        await fs.chmod(this.filePath, 0o600);
      } catch (_) {
        // Filesystem-specific permissions must be reviewed at deployment.
      }
      this.previousHash = hash;
      if (index && !rotated) {
        const kind = activityKind(event);
        const time = Date.parse(event.timestamp);
        if (kind && Number.isFinite(time)) {
          const times = index.times[kind];
          times.splice(boundary(times, time, true), 0, time);
        }
        index.stamps[0] = await this.#stamp(this.filePath);
        this.#activityIndex = index;
      }
      return { eventId: event.eventId, hash };
    });
    this.queue = operation.catch(() => { this.initialized = false; });
    return operation;
  }
}

module.exports = JsonAccessAuditRepository;
