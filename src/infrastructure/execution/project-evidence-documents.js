'use strict';

const { TextDecoder } = require('node:util');
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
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
  return { slot: { state: 'readable' } };
}

// This only attests to the read and the document binding. No payload escapes.
function summarize(received, journal) {
  return Object.freeze({ kind: 'evidence_read', receipt: Object.freeze(received.slot),
    intent: Object.freeze(journal.slot) });
}

module.exports = { inspect, summarize, agreesWithScope };
