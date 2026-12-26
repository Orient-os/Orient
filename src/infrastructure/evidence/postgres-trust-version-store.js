'use strict';

const { Pool } = require('pg');

function invalidState() {
  return Object.assign(new Error('Invalid PostgreSQL trust manifest state'), {
    code: 'EVIDENCE_TRUST_MANIFEST_STORE_INVALID'
  });
}

function state(value) {
  const { version, digest } = value ?? {};
  if (
    !Number.isSafeInteger(version) ||
    version < 1 ||
    typeof digest !== 'string' ||
    !/^[a-f0-9]{64}$/.test(digest)
  ) {
    throw invalidState();
  }
  return { version, digest };
}

// Only the separate, trusted updater receives this pool. Each query runs in
// autocommit mode so the caller never acknowledges a pending transaction.
class PostgresTrustVersionStore {
  #pool;

  constructor(pool) {
    if (!(pool instanceof Pool)) throw new TypeError('A dedicated PostgreSQL updater pool is required');
    this.#pool = pool;
  }

  async read() {
    const { rows } = await this.#pool.query(
      'SELECT m.version::text AS version, m.digest FROM orient_trust.manifest_versions AS m ' +
        'ORDER BY m.version DESC LIMIT 1'
    );
    if (rows.length !== 1) throw invalidState();
    const { version, digest } = rows[0];
    if (version === '0' && digest === '') return null;
    if (typeof version !== 'string' || !/^[1-9][0-9]*$/.test(version)) throw invalidState();
    return state({ version: Number(version), digest });
  }

  async compareAndSet(expected, next) {
    const prior = expected === null ? { version: 0, digest: '' } : state(expected);
    const candidate = state(next);
    if (candidate.version <= prior.version) return false;
    // Old rows remain readable. The unique previous_version constraint gives
    // each one exactly one available successor, even across writer processes.
    const result = await this.#pool.query(
      `INSERT INTO orient_trust.manifest_versions (version, digest, previous_version, previous_digest)
       SELECT $3::bigint, $4::text, version, digest
       FROM orient_trust.manifest_versions WHERE version = $1 AND digest = $2
       ON CONFLICT DO NOTHING RETURNING version::text AS version, digest`,
      [prior.version, prior.digest, candidate.version, candidate.digest]
    );
    if (result.rowCount === 0 && result.rows.length === 0) return false;
    if (
      result.rowCount !== 1 ||
      result.rows.length !== 1 ||
      result.rows[0].version !== String(candidate.version) ||
      result.rows[0].digest !== candidate.digest
    ) {
      throw invalidState();
    }
    return true;
  }
}

module.exports = { PostgresTrustVersionStore };
