'use strict';

const { createHash } = require('node:crypto');
const { TextDecoder } = require('node:util');
const digest = text => createHash('sha256').update(text, 'utf8').digest('hex');
const hash = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const validPath = value => typeof value === 'string' && value.length > 0 && value.length <= 512;
const reject = reason => ({ slot: { state: 'rejected', reason } });
const schema = () => reject('schema');

// JSON.parse validates syntax but overwrites repeated keys. Walk only strings
// and object delimiters in the validated text, comparing decoded names.
function uniqueKeys(text) {
  const stack = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '{') stack.push(new Set());
    else if (text[i] === '}') stack.pop();
    else if (text[i] === '"') {
      const start = i;
      for (i++; i < text.length && text[i] !== '"'; i++) {
        if (text[i] === '\\') i++;
      }
      let next = i + 1;
      while (next < text.length && /\s/.test(text[next])) next++;
      if (text[next] !== ':') continue;
      const key = JSON.parse(text.slice(start, i + 1));
      const names = stack.at(-1);
      if (names.has(key)) return false;
      names.add(key);
    }
  }
  return true;
}

function decode(bytes) {
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return reject('encoding');
  }
  try {
    const doc = JSON.parse(text);
    if (!record(doc) || !uniqueKeys(text)) return schema();
    return { doc };
  } catch (error) {
    if (error instanceof SyntaxError) return schema();
    throw error;
  }
}

function validPaths(items) {
  return items.every(item => record(item) && validPath(item.path)) &&
    new Set(items.map(item => item.path)).size === items.length;
}

function intent(doc) {
  const { version, changes } = doc;
  if (doc.status !== 'pending') return schema();
  const slot = { state: 'present', version, legacy: version < 3, record: 'pending',
    count: 0, metadata: 'not_recorded' };
  if (version === 1) return Object.hasOwn(doc, 'changes') ? schema() : { slot };
  if (!Array.isArray(changes) || !changes.length) return schema();
  if (changes.length > 10) return reject('size');
  if (!validPaths(changes)) return schema();
  let total = 0;
  for (const c of changes) {
    if (typeof c.beforeExists !== 'boolean' || c.action !== (c.beforeExists ? 'update' : 'create') ||
        !hash(c.afterContentSha256)) return schema();
    if (!c.beforeExists) {
      if (c.beforeContent !== null || c.beforeContentSha256 !== null ||
          (version === 3 && (c.beforeType !== 'absent' || c.beforeMode !== null))) return schema();
      continue;
    }
    if (version === 3 && (c.beforeType !== 'regular' || !Number.isInteger(c.beforeMode) ||
        c.beforeMode < 0 || c.beforeMode > 0o777)) return schema();
    if (typeof c.beforeContent !== 'string' || !hash(c.beforeContentSha256)) return schema();
    const bytes = Buffer.byteLength(c.beforeContent);
    total += bytes;
    if (bytes > 256 * 1024 || total > 1024 * 1024) return reject('size');
    if (digest(c.beforeContent) !== c.beforeContentSha256) return reject('integrity');
  }
  slot.count = changes.length;
  if (version === 3) slot.metadata = changes.some(c => c.beforeExists) ? 'unconfirmed' : 'absent';
  return { slot, changes };
}

function receipt(doc) {
  const { result, outcome } = doc;
  const legacy = !Object.hasOwn(doc, 'outcome');
  if (!record(result)) return schema();
  let restored;
  if (legacy || outcome === 'verified') {
    if (result.status !== 'verified' || result.verification?.status !== 'passed' ||
        result.verification.failed !== 0) return schema();
  } else if (outcome === 'rolled_back') {
    restored = result.rollback?.restored;
    if (result.status !== 'failed' || result.rollback?.rolledBack !== true ||
        !Array.isArray(restored) || !restored.length || restored.length > 100 || !validPaths(restored) ||
        !restored.every(item => typeof item.existed === 'boolean' &&
          (item.existed ? hash(item.contentSha256) : item.contentSha256 === null))) return schema();
  } else return schema();

  const changes = result.changeSet?.changes;
  const slot = { state: 'present', version: 1, legacy, record: legacy ? 'legacy' : outcome, count: 0 };
  if (legacy && changes === undefined) return { slot };
  if (!Array.isArray(changes) || !changes.length || !validPaths(changes)) return schema();
  for (const c of changes) {
    if (!['create', 'update'].includes(c.action)) return schema();
    if (typeof c.content === 'string') {
      if (Object.hasOwn(c, 'afterContentSha256') && digest(c.content) !== c.afterContentSha256) {
        return reject('integrity');
      }
    } else if (Object.hasOwn(c, 'content') || !hash(c.afterContentSha256)) return schema();
  }
  slot.count = changes.length;
  return { slot, changes, restored };
}

// Some record versions omit parts of the binding. Never ignore an
// explicitly conflicting value, even when that field is optional.
function agreesWithScope(value, scope) {
  return Object.keys(scope).every(key => !Object.hasOwn(value, key) || value[key] === scope[key]);
}

function inspect(kind, file, scope) {
  if (!file.bytes) return { slot: file };
  const parsed = decode(file.bytes);
  if (!parsed.doc) return parsed;
  const { doc } = parsed;
  const supported = kind === 'receipt' ? doc.version === 1 : [1, 2, 3].includes(doc.version);
  if (!agreesWithScope(doc, scope)) return null;
  if (supported && ['tenantId', 'operationId', 'workspaceId', 'changeSetHash']
    .some(field => !Object.hasOwn(doc, field))) return null;
  if (!Number.isSafeInteger(doc.version)) return schema();
  if (!supported) return reject('unsupported_version');
  if (typeof doc.recordedAt !== 'string' || !Number.isFinite(Date.parse(doc.recordedAt)) ||
      new Date(doc.recordedAt).toISOString() !== doc.recordedAt) return schema();
  return kind === 'receipt' ? receipt(doc) : intent(doc);
}

function matches(applied, changes, restored) {
  if (applied.length !== changes.length || (restored && restored.length !== changes.length)) return false;
  return changes.every((entry, index) => {
    const item = applied[index];
    const after = typeof item.content === 'string' ? digest(item.content) : item.afterContentSha256;
    if (item.path !== entry.path || item.action !== entry.action || after !== entry.afterContentSha256) return false;
    if (!restored) return true;
    const prior = restored[index];
    return prior.path === entry.path && prior.existed === entry.beforeExists &&
      prior.contentSha256 === entry.beforeContentSha256;
  });
}

function report(received, journal, approved) {
  let relation = 'not_comparable';
  if (received.changes && !received.slot.legacy && journal.changes) {
    const bound = approved === undefined || (matches(approved, journal.changes) &&
      approved.every((item, i) => !Object.hasOwn(item, 'expectedContentSha256') ||
        item.expectedContentSha256 === journal.changes[i].beforeContentSha256));
    relation = bound && matches(received.changes, journal.changes, received.restored) ? 'matched' : 'mismatched';
  }
  return Object.freeze({ kind: 'evidence_report', receipt: Object.freeze(received.slot),
    intent: Object.freeze(journal.slot), relation });
}

module.exports = { inspect, report, agreesWithScope, uniqueKeys };
