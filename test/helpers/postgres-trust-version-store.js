'use strict';

const assert = require('node:assert/strict');
const { generateKeyPairSync, randomBytes } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');
const {
  signTrustManifest,
  verifyAndAcceptTrustManifest
} = require('../../src/infrastructure/evidence/trusted-evidence-trust-manifest');

async function proveTrustVersionStore(admin, runtime) {
  const {
    PostgresTrustVersionStore
  } = require('../../src/infrastructure/evidence/postgres-trust-version-store');
  const db = (await admin.query('SELECT current_database() AS db')).rows[0].db;
  assert.match(db, /^orient_startup_[a-f0-9]{32}$/);
  assert.equal(runtime.pathname, '/' + db);
  const writer = new URL(runtime);
  writer.username = 'trust_fixture_' + randomBytes(10).toString('hex');
  writer.password = randomBytes(30).toString('hex');
  const pools = new Set();
  const connect = (url) => {
    const pool = new Pool({
      connectionString: url.toString(),
      max: 1,
      connectionTimeoutMillis: 5000,
      statement_timeout: 5000
    });
    pools.add(pool);
    return pool;
  };
  const sql = fs.readFileSync(
    path.resolve(__dirname, '../../scripts/install-postgres-trust-store.sql'),
    'utf8'
  );
  await admin.query(sql);
  await admin.query('CREATE ROLE ' + writer.username + " LOGIN NOINHERIT PASSWORD '" + writer.password + "'");
  try {
    await admin.query('GRANT USAGE ON SCHEMA orient_trust TO ' + writer.username);
    await admin.query('GRANT SELECT, INSERT ON orient_trust.manifest_versions TO ' + writer.username);
    const runtimeStore = new PostgresTrustVersionStore(connect(runtime));
    const first = connect(writer),
      second = connect(writer);
    const stores = [first, second].map((pool) => new PostgresTrustVersionStore(pool));
    const root = generateKeyPairSync('ed25519');
    const pem = (key) => key.export({ format: 'pem', type: 'spki' });
    const trustedRootKeys = { root: { publicKey: pem(root.publicKey) } };
    const now = '2026-11-02T00:00:00.000Z';
    const candidate = (version) =>
      signTrustManifest(
        {
          version,
          issuedAt: '2026-11-01T00:00:00.000Z',
          expiresAt: '2026-12-01T00:00:00.000Z',
          keys: { signing: { publicKey: pem(generateKeyPairSync('ed25519').publicKey) } }
        },
        { rootKeyId: 'root', rootPrivateKey: root.privateKey.export({ format: 'pem', type: 'pkcs8' }) }
      );
    const accept = (manifest, versionStore) =>
      verifyAndAcceptTrustManifest(manifest, { trustedRootKeys, versionStore, now });
    const one = candidate(1);
    await assert.rejects(runtimeStore.read(), { code: '42501' });
    await assert.rejects(runtimeStore.compareAndSet(null, { version: 1, digest: 'a'.repeat(64) }), {
      code: '42501'
    });
    assert.equal(await stores[0].read(), null);
    // Simulate a reply lost after the server commits. An exact retry can
    // recover by reading the other connection, without writing a second row.
    await assert.rejects(
      accept(one, {
        read: stores[0].read.bind(stores[0]),
        async compareAndSet(expected, next) {
          assert.equal(await stores[0].compareAndSet(expected, next), true);
          throw new Error('simulated acknowledgement loss');
        }
      }),
      /simulated acknowledgement loss/
    );
    const accepted = await accept(one, stores[1]);
    assert.equal(await stores[0].compareAndSet(null, { version: 3, digest: 'c'.repeat(64) }), false);
    const prior = { version: 1, digest: accepted.digest };
    const competing = [candidate(2), candidate(2)];
    // Force both updaters to observe the same real predecessor before racing their writes.
    const snapshots = await Promise.all(stores.map((store) => store.read()));
    assert.deepEqual(snapshots, [prior, prior]);
    const results = await Promise.allSettled(
      stores.map((store, i) =>
        accept(competing[i], {
          read: async () => snapshots[i],
          compareAndSet: store.compareAndSet.bind(store)
        })
      )
    );
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    const won = results.findIndex((r) => r.status === 'fulfilled');
    assert.equal(results[1 - won].reason.code, 'EVIDENCE_TRUST_MANIFEST_STATE_RACE');
    const head = { version: 2, digest: results[won].value.digest };
    const other = { version: 3, digest: 'b'.repeat(64) };
    assert.equal(await stores[0].compareAndSet(prior, other), false);
    assert.equal(await stores[1].compareAndSet({ ...head, digest: 'a'.repeat(64) }, other), false);
    assert.equal(await stores[1].compareAndSet(head, prior), false);
    const append =
      'INSERT INTO orient_trust.manifest_versions(version,digest,previous_version,previous_digest) VALUES ($1,$2,$3,$4)';
    await assert.rejects(first.query(append, [3, other.digest, 2, 'c'.repeat(64)]), { code: '23503' });
    await assert.rejects(first.query(append, [1, other.digest, 2, head.digest]), { code: '23514' });
    await assert.rejects(first.query('DELETE FROM orient_trust.manifest_versions'), { code: '42501' });
    await assert.rejects(first.query('UPDATE orient_trust.manifest_versions SET version=1'), {
      code: '42501'
    });

    // Close an uncommitted writer connection. A newly opened pool must still see the winner.
    const pending = await first.connect();
    try {
      await pending.query('BEGIN');
      await pending.query(append, [other.version, other.digest, head.version, head.digest]);
    } finally {
      pending.release(true);
    }
    await Promise.all([first.end(), second.end()]);
    pools.delete(first);
    pools.delete(second);
    const reopened = connect(writer);
    const restored = new PostgresTrustVersionStore(reopened);
    assert.deepEqual(await restored.read(), head);
    assert.equal((await accept(competing[won], restored)).digest, head.digest);
    await assert.rejects(accept(competing[1 - won], restored), {
      code: 'EVIDENCE_TRUST_MANIFEST_VERSION_CONFLICT'
    });
    await assert.rejects(accept(one, restored), { code: 'EVIDENCE_TRUST_MANIFEST_ROLLBACK' });
    const latest = await accept(candidate(4), restored);
    assert.deepEqual(await restored.read(), { version: 4, digest: latest.digest });
    // Different target versions must also contend for the same predecessor.
    // The primary key on version alone would let both commits through.
    const targets = [candidate(10), candidate(11)];
    const rival = new PostgresTrustVersionStore(connect(writer));
    const rootState = await restored.read();
    const forks = await Promise.allSettled(
      [restored, rival].map((store, i) =>
        accept(targets[i], {
          read: async () => rootState,
          compareAndSet: store.compareAndSet.bind(store)
        })
      )
    );
    assert.equal(forks.filter((r) => r.status === 'fulfilled').length, 1);
    const winner = forks.find((r) => r.status === 'fulfilled').value;
    assert.equal(
      forks.find((r) => r.status === 'rejected').reason.code,
      'EVIDENCE_TRUST_MANIFEST_STATE_RACE'
    );
    assert.deepEqual(await rival.read(), { version: winner.version, digest: winner.digest });
    const history = await reopened.query(
      'SELECT version::int,previous_version::int FROM orient_trust.manifest_versions ORDER BY version'
    );
    assert.deepEqual(
      history.rows.map((r) => [r.version, r.previous_version]),
      [
        [0, null],
        [1, 0],
        [2, 1],
        [4, 2],
        [winner.version, 4]
      ]
    );
  } finally {
    await Promise.all([...pools].map((pool) => pool.end()));
    await admin.query('DROP SCHEMA orient_trust CASCADE');
    await admin.query('DROP ROLE ' + writer.username);
  }
}
module.exports = { proveTrustVersionStore };
