'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const test = require('node:test');
const { Pool } = require('pg');
const { PostgresPersistence } = require('../../src/infrastructure/persistence/postgres/postgres-persistence');
const { tenantId, userId, makeScope, seed, commit, checkCommitted } = require('../helpers/approval-step-start-fixture');

test('PostgreSQL repair and approval checkpoint finish with overlapping row locks', { timeout: 15000 }, async t => {
  const schema = 'orient_approval_' + randomUUID().replaceAll('-', '');
  const admin = new Pool({ connectionString: process.env.DATABASE_URL });
  await admin.query('CREATE SCHEMA ' + schema);
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, options: '-c search_path=' + schema });
  t.after(async () => {
    await pool.end();
    await admin.query('DROP SCHEMA ' + schema + ' CASCADE');
    await admin.end();
  });
  const persistence = new PostgresPersistence({ pool });
  await persistence.initialize();
  const fixture = await seed(persistence);
  const scope = makeScope();
  await persistence.workflows.save(fixture.workflow, tenantId, scope);

  const gate = Promise.withResolvers();
  gate.promise.catch(() => {});
  const locks = new Map();
  let checkpointPid;
  const scopedTransaction = persistence.db.transactionWithPrincipal.bind(persistence.db);
  const transaction = persistence.db.transaction.bind(persistence.db);
  const observe = async (client, work) => {
    await client.query("SET LOCAL lock_timeout = '3s'; SET LOCAL statement_timeout = '5s'");
    return work({
      async query(sql, params) {
        const result = await client.query(sql, params);
        if (/^SELECT (payload FROM workflows|\* FROM approvals).*FOR UPDATE$/.test(sql)) {
          assert.equal(result.rowCount, 1);
          const type = sql.includes(' FROM workflows ') ? 'repair' : 'approval';
          const identity = await client.query(
            "SELECT current_setting('app.orient_tenant_id', true) AS tenant, " +
            "current_setting('app.orient_owner_id', true) AS owner, " +
            "current_setting('app.orient_session_id', true) AS session"
          );
          locks.set(type, { pid: client.processID, ...identity.rows[0] });
          if (locks.size === 2) gate.resolve();
          await gate.promise;
        }
        if (/^INSERT INTO checkpoints\b/.test(sql)) checkpointPid = client.processID;
        return result;
      }
    });
  };
  persistence.db.transactionWithPrincipal = (principal, work) =>
    scopedTransaction(principal, client => observe(client, work));
  persistence.db.transaction = work => transaction(client => observe(client, work));
  const boundedGate = setTimeout(() => gate.reject(new Error('transactions did not acquire both row locks')), 5000);
  const repair = persistence.workflows.repair(fixture.workflow, { ...scope, expectedRevision: 0, targetRevision: 1 });
  const resume = commit(persistence, fixture);
  try {
    const results = await Promise.allSettled([repair, resume]);
    for (const result of results) if (result.status === 'rejected') throw result.reason;
    assert.equal(results[0].value.checkpoint.revision, 1);
    assert.notEqual(locks.get('repair').pid, locks.get('approval').pid);
    for (const operation of ['repair', 'approval']) {
      const { pid, ...identity } = locks.get(operation);
      assert.deepEqual(identity, { tenant: tenantId, owner: userId, session: scope.persistencePrincipal.sessionId },
        operation + ' must use the authenticated persistence principal');
    }
    assert.equal(checkpointPid, locks.get('approval').pid, 'checkpoint must use the backend that locked approval');
  } finally {
    clearTimeout(boundedGate);
    persistence.db.transactionWithPrincipal = scopedTransaction;
    persistence.db.transaction = transaction;
  }
  assert.equal((await persistence.workflows.findById(fixture.workflow.workflowId, tenantId, scope)).checkpoint.revision, 1);
  await checkCommitted(persistence, fixture);
});
