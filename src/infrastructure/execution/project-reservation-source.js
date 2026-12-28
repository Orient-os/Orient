'use strict';

const path = require('node:path');
const { openEvidence } = require('./project-evidence-files');

// JSON.parse otherwise rounds a fractional token very close to an integer.
// Require the writer's canonical integer tokens for all numeric bindings.
function parse(text) {
  if (typeof text !== 'string') throw new Error('Missing reservation data');
  return JSON.parse(text, (key, value, context) => {
    if (typeof value === 'number' && (key === 'revision' || key === 'step' || key === 'planRevision') &&
        context?.source !== String(value)) return NaN;
    return value;
  });
}

function jsonSnapshot({ filePath, maxBytes }, key) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || !path.isAbsolute(filePath) ||
      path.resolve(filePath) !== filePath || filePath === '/') throw new Error('Invalid store binding');
  // Reuse the descriptor walk and stable-file checks, never the repository
  // constructor (initializes missing files) or read() (accepts empty files).
  const files = openEvidence();
  try {
    files.pin(path.dirname(filePath));
    const { bytes } = files.read(path.basename(filePath), maxBytes);
    if (!bytes) throw new Error('Reservation file unavailable');
    const records = parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (!records || typeof records !== 'object' || Array.isArray(records)) throw new Error('Invalid store');
    files.verify();
    return Object.hasOwn(records, key) ? { key, record: records[key] } : null;
  } finally {
    if (!files.close()) throw new Error('Reservation close failed');
  }
}

function sqlSnapshot(rows, postgres) {
  if (!Array.isArray(rows) || rows.length > 1) throw new Error('Invalid reservation rows');
  if (!rows.length) return null;
  const row = rows[0];
  return { key: row.key, record: parse(row.payload), status: row.status,
    ...(postgres ? { tenantId: row.tenant_id } : {}) };
}

async function readSnapshot(source, principal, key) {
  const { db } = source;
  switch (source.kind) {
    case 'json':
      return jsonSnapshot(source, key);
    case 'sqlite':
      // Only an already initialized connection in autocommit mode can give
      // this SELECT its own snapshot. Do not open or migrate a database here.
      if (db.connection.isTransaction !== false) throw new Error('Cannot guarantee a fresh snapshot');
      return sqlSnapshot(db.query('SELECT key, payload, status FROM idempotency WHERE key = ?', [key]), false);
    case 'postgres': {
      const result = await db.transactionWithPrincipal(principal, async client => {
        // Preserve exact numeric tokens across the driver's JSON boundary.
        return client.query(
          'SELECT key, tenant_id, payload::text AS payload, status FROM idempotency WHERE key=$1 AND tenant_id=$2',
          [key, principal.tenantId]);
      });
      return sqlSnapshot(result.rows, true);
    }
    default:
      throw new Error('Unsupported reservation source');
  }
}

module.exports = { readSnapshot };
