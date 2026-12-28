'use strict';
const { checkLocalDecision, validateCheckpoint } = require('./project-decision');


const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ExecutionRepository = require('./json/execution.repository');
const EventRepository = require('./json/event.repository');
const CheckpointRepository = require('./json/checkpoint.repository');
const IdempotencyRepository = require('./json/idempotency.repository');
const ApprovalRepository = require('./json/approval.repository');
const { assertStepStartPrincipal } = require('./approval-step-start');

const MAX_AGGREGATE_JOURNAL_BYTES = 128 * 1024 * 1024;
const AGGREGATE_JOURNAL_FILE = 'execution-aggregate-journal.json';
const AGGREGATE_TEMP_PREFIXES = Object.freeze([
  AGGREGATE_JOURNAL_FILE + '.tmp.',
  'executions.json.tmp.',
  'executions.json.restore.',
  'events.json.tmp.',
  'events.json.restore.',
  'checkpoints.json.tmp.',
  'checkpoints.json.restore.',
  'approvals.json.tmp.',
  'approvals.json.restore.'
]);

function syncDirectory(directory, strict = false) {
  let descriptor;
  try {
    descriptor = fs.openSync(directory, 'r');
    fs.fsyncSync(descriptor);
  } catch (error) {
    if (strict || !['EINVAL', 'ENOTSUP', 'EPERM', 'EISDIR'].includes(error.code)) throw error;
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
}

function aggregateError(message, code, cause) {
  const error = new Error(message, cause ? { cause } : undefined);
  error.code = code;
  return error;
}

function readOnlyNoFollowFlags() {
  const noFollow = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
  return fs.constants.O_RDONLY | noFollow;
}

class JsonPersistence {
  constructor({ dataDirectory, rootDir, onIdentityConflict } = {}) {
    this.dataDirectory = path.resolve(
      dataDirectory ||
      rootDir ||
      path.join(process.cwd(), 'data', 'agent')
    );
    this.rootDir = this.dataDirectory;

    fs.mkdirSync(this.dataDirectory, { recursive: true });

    this.executions = new ExecutionRepository(
      path.join(this.dataDirectory, 'executions.json'), { onIdentityConflict }
    );

    this.events = new EventRepository(
      path.join(this.dataDirectory, 'events.json'), { onIdentityConflict, executionRepository: this.executions }
    );

    this.checkpoints = new CheckpointRepository(
      path.join(this.dataDirectory, 'checkpoints.json')
    );

    this.idempotency = new IdempotencyRepository(
      path.join(this.dataDirectory, 'idempotency.json')
    );

    this.approvals = new ApprovalRepository(
      path.join(this.dataDirectory, 'approvals.json')
    );

    this.aggregateLockPath = path.join(this.dataDirectory, 'execution-aggregate.lock');
    this.aggregateJournalPath = path.join(this.dataDirectory, AGGREGATE_JOURNAL_FILE);
    this.aggregateFiles = [
      { name: 'executions.json', repository: this.executions },
      { name: 'events.json', repository: this.events },
      { name: 'checkpoints.json', repository: this.checkpoints }
    ];

    const acquireExecutionLock = this.executions.withLock.bind(this.executions);
    let lockDepth = 0;
    const withAggregateLock = operation => {
      if (lockDepth > 0) {
        lockDepth += 1;
        try { return operation(); } finally { lockDepth -= 1; }
      }
      return acquireExecutionLock(() => {
        lockDepth += 1;
        try {
          this.recoverAggregateJournal();
          return operation();
        } finally {
          lockDepth -= 1;
        }
      });
    };

    this.executions.lockPath = this.aggregateLockPath;
    this.events.lockPath = this.aggregateLockPath;
    this.checkpoints.lockPath = this.aggregateLockPath;
    this.approvals.lockPath = this.aggregateLockPath;
    this.executions.withLock = withAggregateLock;
    this.events.withLock = withAggregateLock;
    this.checkpoints.withLock = withAggregateLock;
    this.approvals.withLock = withAggregateLock;

    const executionReadRaw = this.executions.readRaw.bind(this.executions);
    const eventRead = this.events.read.bind(this.events);
    const checkpointRead = this.checkpoints.read.bind(this.checkpoints);
    const approvalRead = this.approvals.read.bind(this.approvals);
    this.executions.readRaw = (...args) => withAggregateLock(() => executionReadRaw(...args));
    this.events.read = (...args) => withAggregateLock(() => eventRead(...args));
    this.checkpoints.read = (...args) => withAggregateLock(() => checkpointRead(...args));
    this.approvals.read = (...args) => withAggregateLock(() => approvalRead(...args));

    // Recover and clean up before the adapter can be observed as ready.
    withAggregateLock(() => {
      this.cleanupOrphanAggregateTemps();
    });
  }

  readAggregateBeforeImage(repository, name) {
    let descriptor;
    try {
      descriptor = fs.openSync(repository.filePath, readOnlyNoFollowFlags());
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      if (error.code === 'ELOOP') {
        throw aggregateError(
          'Aggregate storage must be a single-link regular file: ' + name,
          'JSON_AGGREGATE_STORAGE_UNSAFE',
          error
        );
      }
      throw error;
    }
    try {
      const stats = fs.fstatSync(descriptor);
      if (stats.isSymbolicLink() || !stats.isFile() || stats.nlink !== 1) {
        throw aggregateError(
          'Aggregate storage must be a single-link regular file: ' + name,
          'JSON_AGGREGATE_STORAGE_UNSAFE'
        );
      }
      return fs.readFileSync(descriptor);
    } finally {
      try { fs.closeSync(descriptor); } catch {}
    }
  }

  aggregateJournalFiles(version) {
    return version === 2
      ? [...this.aggregateFiles, { name: 'approvals.json', repository: this.approvals }]
      : this.aggregateFiles;
  }

  captureAggregateBeforeImages(version = 1) {
    const beforeImages = this.aggregateJournalFiles(version).map(({ name, repository }) => {
      const bytes = this.readAggregateBeforeImage(repository, name);
      return {
        name,
        exists: bytes !== null,
        bytes: bytes ? bytes.toString('base64') : null,
        byteLength: bytes ? bytes.length : 0,
        sha256: bytes ? crypto.createHash('sha256').update(bytes).digest('hex') : null
      };
    });

    const journal = {
      version,
      state: 'prepared',
      transactionId: crypto.randomUUID(),
      createdAt: new Date().toISOString(),
      beforeImages
    };
    const serialized = Buffer.from(JSON.stringify(journal), 'utf8');
    if (serialized.length > MAX_AGGREGATE_JOURNAL_BYTES) {
      throw aggregateError('Execution aggregate journal exceeds its size limit',
        'JSON_AGGREGATE_JOURNAL_TOO_LARGE');
    }
    return journal;
  }

  writeAggregateJournal(journal, strict = false) {
    const serialized = Buffer.from(JSON.stringify(journal) + '\n', 'utf8');
    if (serialized.length > MAX_AGGREGATE_JOURNAL_BYTES) {
      throw aggregateError('Execution aggregate journal exceeds its size limit',
        'JSON_AGGREGATE_JOURNAL_TOO_LARGE');
    }
    const temporaryPath = this.aggregateJournalPath + '.tmp.' + crypto.randomUUID();
    let descriptor;
    try {
      descriptor = fs.openSync(temporaryPath, 'wx', 0o600);
      fs.writeFileSync(descriptor, serialized);
      fs.fsyncSync(descriptor);
      fs.closeSync(descriptor);
      descriptor = undefined;
      fs.renameSync(temporaryPath, this.aggregateJournalPath);
      syncDirectory(this.dataDirectory, strict);
    } catch (error) {
      if (descriptor !== undefined) { try { fs.closeSync(descriptor); } catch {} }
      try { fs.unlinkSync(temporaryPath); } catch {}
      throw error;
    }
  }

  validateAggregateJournal(journal) {
    if (!journal || ![1, 2].includes(journal.version) ||
        !['prepared', 'committed'].includes(journal.state) ||
        !Array.isArray(journal.beforeImages) ||
        journal.beforeImages.length !== this.aggregateJournalFiles(journal.version).length) {
      throw aggregateError('Execution aggregate journal is invalid',
        'JSON_AGGREGATE_JOURNAL_CORRUPT');
    }

    const files = this.aggregateJournalFiles(journal.version);
    for (let index = 0; index < files.length; index += 1) {
      const expected = files[index].name;
      const image = journal.beforeImages[index];
      if (!image || image.name !== expected || typeof image.exists !== 'boolean') {
        throw aggregateError('Execution aggregate journal file list is invalid',
          'JSON_AGGREGATE_JOURNAL_CORRUPT');
      }
      if (image.exists) {
        if (typeof image.bytes !== 'string' || !Number.isSafeInteger(image.byteLength) ||
            image.byteLength < 0 || typeof image.sha256 !== 'string') {
          throw aggregateError('Execution aggregate journal before-image is invalid',
            'JSON_AGGREGATE_JOURNAL_CORRUPT');
        }
        const bytes = Buffer.from(image.bytes, 'base64');
        const digest = crypto.createHash('sha256').update(bytes).digest('hex');
        if (bytes.length !== image.byteLength || digest !== image.sha256) {
          throw aggregateError('Execution aggregate journal before-image digest mismatch',
            'JSON_AGGREGATE_JOURNAL_CORRUPT');
        }
      } else if (image.bytes !== null || image.byteLength !== 0 || image.sha256 !== null) {
        throw aggregateError('Execution aggregate absent-file marker is invalid',
          'JSON_AGGREGATE_JOURNAL_CORRUPT');
      }
    }
    return journal;
  }

  restoreAggregateBeforeImages(journal) {
    const files = this.aggregateJournalFiles(journal.version);
    for (let index = 0; index < files.length; index += 1) {
      const { repository } = files[index];
      const image = journal.beforeImages[index];
      if (!image.exists) {
        try { fs.unlinkSync(repository.filePath); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
        syncDirectory(path.dirname(repository.filePath));
        continue;
      }

      const bytes = Buffer.from(image.bytes, 'base64');
      const temporaryPath = repository.filePath + '.restore.' + crypto.randomUUID();
      let descriptor;
      try {
        descriptor = fs.openSync(temporaryPath, 'wx', 0o600);
        fs.writeFileSync(descriptor, bytes);
        fs.fsyncSync(descriptor);
        fs.closeSync(descriptor);
        descriptor = undefined;
        fs.renameSync(temporaryPath, repository.filePath);
        syncDirectory(path.dirname(repository.filePath));
      } catch (error) {
        if (descriptor !== undefined) { try { fs.closeSync(descriptor); } catch {} }
        try { fs.unlinkSync(temporaryPath); } catch {}
        throw error;
      }
    }
  }

  removeAggregateJournal() {
    try {
      fs.unlinkSync(this.aggregateJournalPath);
      syncDirectory(this.dataDirectory);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }

  cleanupOrphanAggregateTemps() {
    let names;
    try {
      names = fs.readdirSync(this.dataDirectory);
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw aggregateError('Execution aggregate recovery failed; reads are blocked',
        'JSON_AGGREGATE_RECOVERY_FAILED', error);
    }
    let removed = false;
    for (const name of names) {
      if (!AGGREGATE_TEMP_PREFIXES.some(prefix => name.startsWith(prefix))) continue;
      const candidate = path.join(this.dataDirectory, name);
      let stats;
      try {
        stats = fs.lstatSync(candidate);
      } catch (error) {
        if (error.code === 'ENOENT') continue;
        throw aggregateError('Execution aggregate recovery failed; reads are blocked',
          'JSON_AGGREGATE_RECOVERY_FAILED', error);
      }
      if (stats.isSymbolicLink() || !stats.isFile()) continue;
      try {
        fs.unlinkSync(candidate);
        removed = true;
      } catch (error) {
        if (error.code !== 'ENOENT') {
          throw aggregateError('Execution aggregate recovery failed; reads are blocked',
            'JSON_AGGREGATE_RECOVERY_FAILED', error);
        }
      }
    }
    if (removed) {
      try {
        syncDirectory(this.dataDirectory);
      } catch (error) {
        throw aggregateError('Execution aggregate recovery failed; reads are blocked',
          'JSON_AGGREGATE_RECOVERY_FAILED', error);
      }
    }
  }

  readAggregateJournalState() {
    let descriptor;
    try {
      descriptor = fs.openSync(this.aggregateJournalPath, readOnlyNoFollowFlags());
    } catch {
      return null;
    }
    try {
      const stats = fs.fstatSync(descriptor, { bigint: true });
      if (stats.isSymbolicLink() || !stats.isFile() || stats.nlink !== 1n ||
          stats.size > BigInt(MAX_AGGREGATE_JOURNAL_BYTES)) {
        return null;
      }
      return JSON.parse(fs.readFileSync(descriptor, 'utf8'))?.state || null;
    } catch {
      return null;
    } finally {
      try { fs.closeSync(descriptor); } catch {}
    }
  }

  recoverAggregateJournal() {
    let descriptor;
    try {
      descriptor = fs.openSync(this.aggregateJournalPath, readOnlyNoFollowFlags());
    } catch (error) {
      if (error.code === 'ENOENT') return;
      if (error.code === 'ELOOP') {
        throw aggregateError('Execution aggregate journal is not a bounded private regular file',
          'JSON_AGGREGATE_JOURNAL_CORRUPT', error);
      }
      throw aggregateError('Execution aggregate journal cannot be read',
        'JSON_AGGREGATE_RECOVERY_FAILED', error);
    }

    let raw;
    try {
      const stats = fs.fstatSync(descriptor, { bigint: true });
      if (stats.isSymbolicLink() || !stats.isFile() || stats.nlink !== 1n ||
          stats.size > BigInt(MAX_AGGREGATE_JOURNAL_BYTES)) {
        throw aggregateError('Execution aggregate journal is not a bounded private regular file',
          'JSON_AGGREGATE_JOURNAL_CORRUPT');
      }
      if (process.platform !== 'win32' && typeof process.getuid === 'function' &&
          (stats.uid !== BigInt(process.getuid()) || (stats.mode & 0o7777n) !== 0o600n)) {
        throw aggregateError('Execution aggregate journal ownership or permissions are invalid',
          'JSON_AGGREGATE_JOURNAL_CORRUPT');
      }
      const size = Number(stats.size);
      const buffer = Buffer.allocUnsafe(size);
      let offset = 0;
      while (offset < size) {
        const count = fs.readSync(descriptor, buffer, offset, size - offset, offset);
        if (count === 0) break;
        offset += count;
      }
      if (offset !== size) {
        throw aggregateError('Execution aggregate journal cannot be read',
          'JSON_AGGREGATE_RECOVERY_FAILED');
      }
      raw = buffer.toString('utf8');
    } catch (error) {
      if (error?.code === 'JSON_AGGREGATE_JOURNAL_CORRUPT' ||
          error?.code === 'JSON_AGGREGATE_RECOVERY_FAILED') {
        throw error;
      }
      throw aggregateError('Execution aggregate journal cannot be read',
        'JSON_AGGREGATE_RECOVERY_FAILED', error);
    } finally {
      try { fs.closeSync(descriptor); } catch {}
    }

    let journal;
    try {
      journal = this.validateAggregateJournal(JSON.parse(raw));
    } catch (error) {
      if (error.code) throw error;
      throw aggregateError('Execution aggregate journal cannot be parsed',
        'JSON_AGGREGATE_JOURNAL_CORRUPT', error);
    }

    try {
      if (journal.state === 'prepared') this.restoreAggregateBeforeImages(journal);
      this.removeAggregateJournal();
    } catch (error) {
      throw aggregateError('Execution aggregate recovery failed; reads are blocked',
        'JSON_AGGREGATE_RECOVERY_FAILED', error);
    }
  }

  commitExecutionAggregate({ execution, executionMode = 'update', events = [], checkpoint, options = {} } = {}) {
    if (!execution || !checkpoint || !Array.isArray(events)) {
      throw new TypeError('execution, events, and checkpoint are required for aggregate commit');
    }

    const commit = () => {
      const snapshot = executionMode === 'insert'
        ? this.executions.insert(execution, options)
        : this.executions.update(execution.executionId, execution, options);
      if (!snapshot) throw aggregateError('Execution aggregate target does not exist', 'EXECUTION_NOT_FOUND');
      const persistedEvents = this.events.appendMany(events, options);
      const result = { snapshot, events: persistedEvents, checkpoint: this.checkpoints.save(checkpoint, options) };
      if (options.projectDecision) validateCheckpoint(result, execution, options.projectDecision, options.projectTerminal);
      return result;
    };
    if (!options.projectDecision) return this.withAggregateJournal(1, commit);
    // Recovery runs on aggregate lock entry. The reservation is a separate
    // commitment and deliberately stays outside the journal's before images.
    return this.executions.withLock(() => this.idempotency.withLock(() => {
      checkLocalDecision(this, execution, options);
      return this.withAggregateJournal(1, commit, true);
    }));
  }

  commitApprovalStepStart(snapshot, options) {
    assertStepStartPrincipal(snapshot, options);
    return this.withAggregateJournal(2, () => {
      if (!this.executions.findById(snapshot.executionId, options)) {
        throw aggregateError('Execution aggregate target does not exist', 'EXECUTION_NOT_FOUND');
      }
      this.approvals.consumeForStepStart(snapshot, options);
      return this.checkpoints.save(snapshot, options);
    });
  }

  withAggregateJournal(version, work, strict = false) {
    return this.executions.withLock(() => {
      const journal = this.captureAggregateBeforeImages(version);
      this.writeAggregateJournal(journal, strict);
      let result;
      try {
        result = work();
        this.writeAggregateJournal({ ...journal, state: 'committed' }, strict);
      } catch (error) {
        let committedMarker;
        try {
          const state = this.readAggregateJournalState();
          if ((strict || version === 2) && !state) {
            throw aggregateError('Approval checkpoint journal state cannot be confirmed', 'JSON_AGGREGATE_RECOVERY_FAILED');
          }
          committedMarker = state === 'committed';
        } catch (recoveryError) {
          error.recoveryRequired = true;
          error.rollbackError = recoveryError;
          throw error;
        }
        if (strict && committedMarker) {
          error.recoveryRequired = true;
          throw error;
        }
        if (!committedMarker) {
          try {
            this.restoreAggregateBeforeImages(journal);
            this.removeAggregateJournal();
          } catch (rollbackError) {
            error.rollbackError = rollbackError;
            error.recoveryRequired = true;
          }
          throw error;
        }
      }
      try { this.removeAggregateJournal(); } catch {}
      return result;
    });
  }

  async countUnowned({ tenantId = null, persistencePrincipal } = {}) {
    return {
      executions: this.executions.count({
        tenantId, persistencePrincipal, includeUnowned: true
      }),
      events: this.events.count({
        tenantId, persistencePrincipal, includeUnowned: true
      }),
      approvals: await this.approvals.count({
        tenantId, persistencePrincipal, includeUnowned: true
      }),
      checkpoints: this.checkpoints.count({
        persistencePrincipal, includeUnowned: true
      })
    };
  }

  health() {
    return {
      adapter: 'json',
      ready: true,
      dataDirectory: this.dataDirectory,
      repositories: {
        executions: true,
        events: true,
        checkpoints: true,
        idempotency: true,
        approvals: true
      }
    };
  }
}

module.exports = JsonPersistence;
