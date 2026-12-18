'use strict';

const fs = require('node:fs/promises');
const { constants, realpathSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const ensurePrivateStorageDirectory = require('../filesystem/private-storage-directory');

const TYPES = new Set([
  'action.started', 'action.succeeded', 'action.failed', 'action.denied',
  'approval.requested', 'approval.granted', 'approval.denied', 'approval.expired'
]);
const CAPACITY_BYTES = 16 * 1024 * 1024;
const MAX_LEDGER_BYTES = 128 * 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function auditError(code) {
  return Object.assign(new Error('Action audit storage is unavailable'), { code });
}

function metadata({ type, actionId, approvalId, tool, step }) {
  if (!TYPES.has(type)) throw auditError('ACTION_AUDIT_EVENT_INVALID');
  return {
    type,
    actionId: typeof actionId === 'string' && UUID.test(actionId) ? actionId : null,
    approvalId: typeof approvalId === 'string' && UUID.test(approvalId) ? approvalId : null,
    tool: typeof tool === 'string' && /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/.test(tool) && tool.length <= 64 ? tool : null,
    step: Number.isSafeInteger(step) && step > 0 ? step : null
  };
}

function hash(record) {
  return createHash('sha256').update(JSON.stringify(record)).digest('hex');
}

function invalid(sequence, reason) {
  return { ok: false, sequence, reason };
}

function inspect(raw, offset, previousHash) {
  const lines = raw.split('\n');
  const terminated = lines.pop() === '';
  const records = [];
  const broken = (sequence, reason) => ({ result: invalid(sequence, reason) });

  for (const line of lines) {
    const sequence = offset + records.length + 1;
    let record;
    try {
      record = JSON.parse(line);
      const { timestamp, sequence: storedSequence, previousHash: storedPreviousHash, hash: digest, ...data } = record;
      if (storedSequence !== sequence) return broken(sequence, 'SEQUENCE_MISMATCH');
      if (storedPreviousHash !== previousHash) return broken(sequence, 'PREVIOUS_HASH_MISMATCH');
      if (typeof timestamp !== 'string' || !Number.isFinite(Date.parse(timestamp)) ||
          JSON.stringify(data) !== JSON.stringify(metadata(data))) return broken(sequence, 'INVALID_RECORD');
      if (hash({ sequence, timestamp, previousHash, ...data }) !== digest) return broken(sequence, 'HASH_MISMATCH');
      previousHash = digest;
    } catch {
      return broken(sequence, 'INVALID_RECORD');
    }
    records.push(record);
  }

  if (!terminated) return broken(offset + records.length + 1, 'UNTERMINATED_RECORD');
  return { result: { ok: true, records: records.length }, records, previousHash, raw };
}

class ActionAuditLedger {
  #queue = Promise.resolve();
  #tail = null;

  static runtimeFile({ projectRoot, ownerDataRoot, directory = process.env.ORIENT_ACTION_AUDIT_DIRECTORY ||
    path.join(os.homedir(), '.orient', 'action-audit') } = {}) {
    const root = realpathSync(projectRoot);
    const deployment = createHash('sha256').update(JSON.stringify([root, path.resolve(ownerDataRoot)])).digest('hex');
    const requested = path.resolve(directory, deployment);
    function assertOutsideWorkspace(candidate) {
      const relative = path.relative(root, candidate);
      if (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)) {
        throw auditError('ACTION_AUDIT_INSIDE_WORKSPACE');
      }
    }
    assertOutsideWorkspace(requested);
    const canonical = ensurePrivateStorageDirectory(requested, { create: false });
    assertOutsideWorkspace(canonical);
    return path.join(canonical, 'agent-actions.jsonl');
  }

  constructor(file, { clock = () => new Date(), segmentBytes = CAPACITY_BYTES, maxLedgerBytes = MAX_LEDGER_BYTES } = {}) {
    if (!Number.isSafeInteger(segmentBytes) || segmentBytes < 1 || segmentBytes > CAPACITY_BYTES) {
      throw auditError('ACTION_AUDIT_INVALID_SEGMENT_SIZE');
    }
    if (!Number.isSafeInteger(maxLedgerBytes) || maxLedgerBytes < segmentBytes || maxLedgerBytes > MAX_LEDGER_BYTES) {
      throw auditError('ACTION_AUDIT_INVALID_LEDGER_SIZE');
    }
    this.maxLedgerBytes = maxLedgerBytes;
    this.file = path.resolve(file);
    this.clock = clock;
    this.segmentBytes = segmentBytes;
  }

  #exclusive(operation) {
    const run = this.#queue.then(async () => {
      if (!Number.isInteger(constants.O_NOFOLLOW)) throw auditError('ACTION_AUDIT_UNSAFE_FILESYSTEM');
      const directory = ensurePrivateStorageDirectory(path.dirname(this.file), { mode: 0o700 });
      const file = path.join(directory, path.basename(this.file));
      const lock = file + '.lock';
      const owner = await fs.open(lock, 'wx', 0o600);
      try {
        return await operation(file, directory);
      } finally {
        await owner.close();
        await fs.unlink(lock);
      }
    });
    this.#queue = run.catch(() => {});
    return run;
  }

  async #open(file, flags) {
    const handle = await fs.open(file, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600 ||
          (typeof process.getuid === 'function' && stat.uid !== process.getuid())) {
        throw auditError('ACTION_AUDIT_UNSAFE_FILE');
      }
      if (stat.size > CAPACITY_BYTES) throw auditError('ACTION_AUDIT_CAPACITY');
      return handle;
    } catch (error) {
      await handle.close();
      throw error;
    }
  }

  async #read(file, offset, previousHash) {
    let handle;
    try {
      handle = await this.#open(file, constants.O_RDONLY);
      return inspect(await handle.readFile('utf8'), offset, previousHash);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return null;
    } finally {
      await handle?.close();
    }
  }

  async #archives(file, directory) {
    const prefix = path.basename(file) + '.segment-';
    return (await fs.readdir(directory))
      .filter(name => name.startsWith(prefix))
      .map(name => name.slice(prefix.length))
      .filter(suffix => /^[1-9][0-9]*$/.test(suffix) && Number.isSafeInteger(Number(suffix)))
      .sort((a, b) => Number(a) - Number(b));
  }

  #stamp(stat) {
    return [stat.dev, stat.ino, stat.mode, stat.nlink, stat.uid, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
  }

  async #stampFile(file) {
    try {
      return this.#stamp(await fs.lstat(file, { bigint: true }));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return null;
    }
  }

  async #tailState(file, directory) {
    const archives = await this.#archives(file, directory);
    const paths = [...archives.map(end => file + '.segment-' + end), file];
    const stamps = new Map(await Promise.all(paths.map(async entry => [entry, await this.#stampFile(entry)])));
    if (this.#tail?.stamps.size === stamps.size &&
        [...stamps].every(([entry, stamp]) => this.#tail.stamps.get(entry) === stamp)) {
      return this.#tail;
    }
    const { result, previousHash, activeBytes, totalBytes } = this.#verified(await this.#scan(file, directory, { archives }));
    return { records: result.records, previousHash, activeBytes, totalBytes, stamps };
  }

  async #scan(file, directory, { recent = 0, exportAll = false, checkpoint = null, archives = null } = {}) {
    const ends = (archives || await this.#archives(file, directory)).map(Number);
    let records = 0;
    let previousHash = null;
    let activeBytes = 0;
    let totalBytes = 0;
    let matchedHash = null;
    let present = false;
    let recentRecords = [];
    const raw = [];
    for (const end of [...ends, null]) {
      const segment = await this.#read(end === null ? file : file + '.segment-' + end, records, previousHash);
      if (!segment) {
        if (end === null) continue;
        return { result: invalid(records + 1, 'SEGMENT_MISSING') };
      }
      present = true;
      if (!segment.result.ok) return segment;
      if (end !== null && (end <= records || end !== records + segment.records.length)) {
        return { result: invalid(records + segment.records.length + 1, 'SEGMENT_LENGTH_MISMATCH') };
      }
      if (checkpoint && checkpoint.sequence > records && checkpoint.sequence <= records + segment.records.length) {
        matchedHash = segment.records[checkpoint.sequence - records - 1].hash;
      }
      if (recent) recentRecords = recentRecords.concat(segment.records.slice(-recent)).slice(-recent);
      if (exportAll) raw.push(segment.raw);
      const bytes = Buffer.byteLength(segment.raw);
      totalBytes += bytes;
      if (end === null) activeBytes = bytes;
      records += segment.records.length;
      previousHash = segment.previousHash;
    }
    if (checkpoint && records < checkpoint.sequence) {
      return { result: invalid(records + 1, 'CHECKPOINT_RECORD_MISSING') };
    }
    if (checkpoint && matchedHash !== checkpoint.hash) {
      return { result: invalid(checkpoint.sequence, 'CHECKPOINT_HASH_MISMATCH') };
    }

    return { result: { ok: true, records }, present, previousHash, activeBytes, totalBytes, recentRecords, raw };
  }

  #verified(snapshot) {
    if (!snapshot.result.ok) throw auditError('ACTION_AUDIT_INTEGRITY_FAILED');
    return snapshot;
  }

  async #syncDirectory(directory) {
    const folder = await fs.open(directory, constants.O_RDONLY);
    try { await folder.sync(); } finally { await folder.close(); }
  }

  record(event) {
    return this.#exclusive(async (file, directory) => {
      const { records, previousHash, activeBytes, totalBytes, stamps } = await this.#tailState(file, directory);
      const payload = {
        sequence: records + 1,
        timestamp: new Date(this.clock()).toISOString(),
        previousHash,
        ...metadata(event)
      };
      const record = { ...payload, hash: hash(payload) };
      const line = JSON.stringify(record) + '\n';
      const lineBytes = Buffer.byteLength(line);
      if (lineBytes > this.segmentBytes || totalBytes + lineBytes > this.maxLedgerBytes) {
        throw auditError('ACTION_AUDIT_CAPACITY');
      }
      this.#tail = null;
      const rotate = activeBytes + lineBytes > this.segmentBytes;
      if (rotate) {
        const archive = file + '.segment-' + records;
        await fs.rename(file, archive);
        stamps.set(archive, await this.#stampFile(archive));
        await this.#syncDirectory(directory);
      }
      const handle = await this.#open(file, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND);
      try {
        await handle.appendFile(line, 'utf8');
        await handle.sync();
        stamps.set(file, this.#stamp(await handle.stat({ bigint: true })));
      } finally {
        await handle.close();
      }
      if (rotate || activeBytes === 0) await this.#syncDirectory(directory);
      this.#tail = {
        records: record.sequence, previousHash: record.hash, totalBytes: totalBytes + lineBytes,
        activeBytes: (rotate ? 0 : activeBytes) + lineBytes, stamps
      };
      return record;
    });
  }

  verify(checkpoint = null) {
    if (checkpoint && (checkpoint.version !== 1 || !Number.isSafeInteger(checkpoint.sequence) ||
        checkpoint.sequence < 1 || typeof checkpoint.hash !== 'string' || !/^[a-f0-9]{64}$/.test(checkpoint.hash))) {
      throw auditError('ACTION_AUDIT_CHECKPOINT_INVALID');
    }
    return this.#exclusive(async (file, directory) => {
      const snapshot = await this.#scan(file, directory, { checkpoint });
      if (!snapshot.result.ok) return snapshot.result;
      return snapshot.present ? snapshot.result : invalid(1, 'LEDGER_MISSING');
    });
  }

  checkpoint() {
    return this.#exclusive(async (file, directory) => {
      const snapshot = this.#verified(await this.#scan(file, directory));
      if (!snapshot.previousHash) throw auditError('ACTION_AUDIT_LEDGER_EMPTY');
      return { version: 1, sequence: snapshot.result.records, hash: snapshot.previousHash };
    });
  }

  listRecent(limit = 100) {
    const recent = Number.isInteger(limit) ? Math.min(200, Math.max(1, limit)) : 100;
    return this.#exclusive(async (file, directory) => {
      const snapshot = this.#verified(await this.#scan(file, directory, { recent }));
      return snapshot.recentRecords.reverse();
    });
  }

  export() {
    return this.#exclusive(async (file, directory) => {
      const snapshot = this.#verified(await this.#scan(file, directory, { exportAll: true }));
      if (!snapshot.present) throw auditError('ACTION_AUDIT_LEDGER_MISSING');
      return snapshot.raw.join('');
    });
  }
}

module.exports = ActionAuditLedger;
