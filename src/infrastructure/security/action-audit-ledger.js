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

function inspect(raw) {
  const lines = raw.split('\n');
  const terminated = lines.pop() === '';
  const records = [];
  let previousHash = null;
  const invalid = (sequence, reason) => ({ result: { ok: false, sequence, reason } });

  for (const line of lines) {
    const sequence = records.length + 1;
    let record;
    try {
      record = JSON.parse(line);
      const { timestamp, sequence: storedSequence, previousHash: storedPreviousHash, hash: digest, ...data } = record;
      if (storedSequence !== sequence) return invalid(sequence, 'SEQUENCE_MISMATCH');
      if (storedPreviousHash !== previousHash) return invalid(sequence, 'PREVIOUS_HASH_MISMATCH');
      if (typeof timestamp !== 'string' || !Number.isFinite(Date.parse(timestamp)) ||
          JSON.stringify(data) !== JSON.stringify(metadata(data))) return invalid(sequence, 'INVALID_RECORD');
      if (hash({ sequence, timestamp, previousHash, ...data }) !== digest) return invalid(sequence, 'HASH_MISMATCH');
      previousHash = digest;
    } catch {
      return invalid(sequence, 'INVALID_RECORD');
    }
    records.push(record);
  }

  if (!terminated) return invalid(records.length + 1, 'UNTERMINATED_RECORD');
  return { result: { ok: true, records: records.length }, records, previousHash, raw };
}

class ActionAuditLedger {
  #queue = Promise.resolve();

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

  constructor(file, { clock = () => new Date() } = {}) {
    this.file = path.resolve(file);
    this.clock = clock;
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

  async #read(file) {
    let handle;
    try {
      handle = await this.#open(file, constants.O_RDONLY);
      return inspect(await handle.readFile('utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return { ...inspect(''), missing: true };
    } finally {
      await handle?.close();
    }
  }

  #verified(snapshot) {
    if (!snapshot.result.ok) throw auditError('ACTION_AUDIT_INTEGRITY_FAILED');
    return snapshot;
  }

  record(event) {
    return this.#exclusive(async (file, directory) => {
      const { records, previousHash, raw } = this.#verified(await this.#read(file));
      const payload = {
        sequence: records.length + 1,
        timestamp: new Date(this.clock()).toISOString(),
        previousHash,
        ...metadata(event)
      };
      const record = { ...payload, hash: hash(payload) };
      const line = JSON.stringify(record) + '\n';
      if (Buffer.byteLength(raw) + Buffer.byteLength(line) > CAPACITY_BYTES) throw auditError('ACTION_AUDIT_CAPACITY');
      const handle = await this.#open(file, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND);
      try {
        await handle.appendFile(line, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      if (records.length === 0) {
        const folder = await fs.open(directory, constants.O_RDONLY);
        try { await folder.sync(); } finally { await folder.close(); }
      }
      return record;
    });
  }

  verify() {
    return this.#exclusive(async file => {
      const snapshot = await this.#read(file);
      return snapshot.missing ? { ok: false, sequence: 1, reason: 'LEDGER_MISSING' } : snapshot.result;
    });
  }

  listRecent(limit = 100) {
    const size = Number.isInteger(limit) ? Math.min(200, Math.max(1, limit)) : 100;
    return this.#exclusive(async file => this.#verified(await this.#read(file)).records.slice(-size).reverse());
  }

  export() {
    return this.#exclusive(async file => {
      const snapshot = this.#verified(await this.#read(file));
      if (snapshot.missing) throw auditError('ACTION_AUDIT_LEDGER_MISSING');
      return snapshot.raw;
    });
  }
}

module.exports = ActionAuditLedger;
