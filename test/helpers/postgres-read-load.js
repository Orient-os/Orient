'use strict';

const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');
const { availableParallelism } = require('node:os');
const { setTimeout: delay } = require('node:timers/promises');
const { Pool } = require('pg');
const { PostgresPersistence } = require('../../src/infrastructure/persistence/postgres/postgres-persistence');
const { createPersistencePrincipal } = require('../../src/core/security/persistence-principal');

const ms = (value) => Number(value.toFixed(3));
function percentiles(values) {
  values.sort((a, b) => a - b);
  const at = (p) => ms(values[Math.ceil(values.length * p) - 1]);
  return { p50: at(0.5), p95: at(0.95), p99: at(0.99) };
}

// The integration suite owns a fresh, disposable database. Only its fixture
// connection may hold the test lock. Reads use the provisioned Runtime role.
async function measureCallerReads(admin, runtimeUrl, cases) {
  const limit = 2;
  const concurrency = 16;
  const soak = process.env.ORIENT_TEST_POSTGRES_SOAK === '1';
  // Fixed work and pacing. A slow database never triggers a catch-up burst.
  const batches = soak ? 1201 : 8;
  const pauseMs = soak ? 250 : 0;
  const requests = batches * concurrency;
  const pool = new Pool({
    connectionString: runtimeUrl,
    max: limit,
    connectionTimeoutMillis: 5000,
    statement_timeout: 5000,
    options: '-c lock_timeout=200ms'
  });
  const acquire = [],
    latency = [];
  let measuring = false,
    peakWaiting = 0,
    peakActive = 0;
  const measuredPool = {
    query: pool.query.bind(pool),
    async connect() {
      if (!measuring) return pool.connect();
      const start = performance.now();
      const client = await pool.connect();
      acquire.push(performance.now() - start);
      peakActive = Math.max(peakActive, pool.totalCount - pool.idleCount);
      // pg-pool first schedules even idle checkouts. Sample after dispatch
      // so those checkouts do not count as requests queued behind the pool.
      peakWaiting = Math.max(peakWaiting, pool.waitingCount);
      return client;
    }
  };
  const store = new PostgresPersistence({ pool: measuredPool });
  async function read(index) {
    const { tenantId, userId, expected } = cases[index % cases.length];
    const persistencePrincipal = createPersistencePrincipal({
      role: 'user',
      tenantId,
      userId,
      sessionId: 'bench-' + index
    });
    const result = await store.executions.findPage({ tenantId, persistencePrincipal, limit: 8, offset: 0 });
    assert.equal(result.total, expected.length);
    assert.deepEqual(
      result.executions.map((row) => row.executionId),
      expected
    );
  }
  try {
    const startLedger = performance.now();
    const { currentVersion } = await store.checkSchemaForRuntime();
    const ledgerMs = ms(performance.now() - startLedger);
    const identity = (
      await pool.query(`SELECT current_database() AS db, current_user AS role,
      current_setting('server_version_num')::int AS version,
      has_table_privilege(current_user, 'public.executions', 'UPDATE') AS writable`)
    ).rows[0];
    assert.equal(identity.role, 'orient_runtime_login');
    assert.equal(identity.writable, false);
    assert.match(identity.db, /^orient_startup_[a-f0-9]{32}$/);
    // Require both connections to observe real lock timeout errors, then
    // exercise all four tenant/user pairs through the same pool after release.
    const blocker = await admin.connect();
    let lockTimeouts = 0;
    try {
      assert.equal((await blocker.query('SELECT current_database() AS db')).rows[0].db, identity.db);
      await blocker.query('BEGIN');
      await blocker.query("SET LOCAL lock_timeout = '2s'");
      await blocker.query('LOCK TABLE public.executions IN ACCESS EXCLUSIVE MODE');
      const blocked = await Promise.allSettled([read(0), read(1)]);
      for (const result of blocked) {
        assert.equal(result.status, 'rejected');
        assert.equal(result.reason.code, '55P03');
        lockTimeouts++;
      }
    } finally {
      try {
        await blocker.query('ROLLBACK');
      } finally {
        blocker.release();
      }
    }
    const restored = await Promise.allSettled(cases.map((_, i) => read(i)));
    const rejected = restored.find((r) => r.status === 'rejected');
    if (rejected) throw rejected.reason;
    const recoveryReads = restored.length;
    const cpu = process.cpuUsage(),
      start = performance.now();
    let peak = process.memoryUsage().rss,
      errors = 0;
    measuring = true;
    for (let offset = 0; offset < requests; offset += concurrency) {
      if (offset && pauseMs) await delay(pauseMs);
      const batch = await Promise.allSettled(
        Array.from({ length: concurrency }, async (_, i) => {
          const begin = performance.now();
          await read(offset + i);
          latency.push(performance.now() - begin);
          peak = Math.max(peak, process.memoryUsage().rss);
        })
      );
      errors += batch.filter((result) => result.status === 'rejected').length;
      if (errors) throw batch.find((result) => result.status === 'rejected').reason;
    }
    measuring = false;
    const duration = performance.now() - start,
      delta = process.cpuUsage(cpu);
    // Hold both connections simultaneously to inspect each pooled session.
    const clients = [];
    try {
      for (let i = 0; i < limit; i++) clients.push(await pool.connect());
      for (const client of clients) {
        const row = (
          await client.query(`SELECT
          nullif(current_setting('app.orient_tenant_id', true), '') AS tenant,
          nullif(current_setting('app.orient_owner_id', true), '') AS owner,
          nullif(current_setting('app.orient_session_id', true), '') AS session`)
        ).rows[0];
        assert.deepEqual(row, { tenant: null, owner: null, session: null });
      }
    } finally {
      clients.forEach((client) => client.release());
    }
    return {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      cpus: availableParallelism(),
      postgres: identity.version,
      schemaVersion: currentVersion,
      ledgerMs,
      tenants: new Set(cases.map((c) => c.tenantId)).size,
      requests,
      concurrency,
      pauseMs,
      elapsedMs: ms(duration),
      errors,
      lockTimeouts,
      recoveryReads,
      latencyMs: percentiles(latency),
      throughputPerSec: Math.round((1000 * requests) / duration),
      cpuMs: ms((delta.user + delta.system) / 1000),
      peakRSSMiB: Math.round(peak / 1048576),
      pool: {
        limit,
        peakActive,
        peakWaiting,
        checkouts: acquire.length,
        acquireMs: percentiles(acquire),
        pendingAfter: pool.waitingCount,
        checkedOutAfter: pool.totalCount - pool.idleCount
      }
    };
  } finally {
    await pool.end();
  }
}

module.exports = { measureCallerReads };
