'use strict';

const assert = require('node:assert/strict');
const { fork } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const { Pool } = require('pg');
const ApprovalService = require('../../src/core/agent/approval/approval-service');
const { createPersistencePrincipal } = require('../../src/core/security/persistence-principal');
const JsonPersistence = require('../../src/infrastructure/persistence/json-persistence');
const SqlitePersistence = require('../../src/infrastructure/persistence/sqlite/sqlite-persistence');
const { PostgresPersistence } = require('../../src/infrastructure/persistence/postgres/postgres-persistence');

const tenantId = 'combined-464';
const userId = 'owner';
const makeScope = () => ({
  tenantId,
  persistencePrincipal: createPersistencePrincipal({ tenantId, userId, role: 'owner', sessionId: 'verify-owner' })
});

async function seed(persistence) {
  const scope = makeScope();
  const execution = { executionId: randomUUID(), tenantId, userId, status: 'running', metadata: { tenantId } };
  const step = { step: 1, planRevision: 1, tool: 'project.execute_change', operationId: randomUUID() };
  const approvals = new ApprovalService({ repository: persistence.approvals, tenantId });
  await persistence.executions.insert(execution, scope);
  const approval = await approvals.issue({ ...scope, ...step, executionId: execution.executionId, capability: 'workspace.write' });
  await persistence.approvals.recordDecision(approval.approvalId, {
    status: 'approved', actorId: userId, decidedAt: new Date().toISOString()
  }, tenantId, () => Date.now(), scope.persistencePrincipal);
  return {
    snapshot: { ...execution, steps: [{ ...step, status: 'running' }] },
    approvalConsumption: { ...step, approvalId: approval.approvalId },
    workflow: { workflowId: randomUUID(), userId, tenantId, state: 'WAITING',
      metadata: { approvalBlocked: true, approvalExecutionId: execution.executionId } }
  };
}

async function commit(persistence, fixture) {
  return persistence.commitApprovalStepStart(fixture.snapshot, {
    ...makeScope(), approvalConsumption: fixture.approvalConsumption, reason: 'step_started'
  });
}

async function checkCommitted(persistence, fixture) {
  const scope = makeScope();
  const { approvalId, operationId } = fixture.approvalConsumption;
  const approval = await persistence.approvals.findById(approvalId, scope);
  const checkpoint = await persistence.checkpoints.findLatest(fixture.snapshot.executionId, scope);
  assert.equal(approval.used, true);
  assert.equal(checkpoint.snapshot.steps[0].operationId, operationId);
}

function temporaryRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-combined-464-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

async function sqliteWorker() {
  const { filePath, fixture, role, gate } = workerData;
  const persistence = new SqlitePersistence({ filePath });
  const start = once(parentPort, 'message');
  parentPort.postMessage('ready');
  try {
    await start;
    if (role === 'resume') {
      const save = persistence.checkpoints.save.bind(persistence.checkpoints);
      persistence.checkpoints.save = (...args) => {
        parentPort.postMessage('checkpoint-write-lock-held');
        assert.notEqual(Atomics.wait(gate, 0, 0, 4000), 'timed-out');
        return save(...args);
      };
      await commit(persistence, fixture);
      parentPort.postMessage('resumed');
    } else {
      const transaction = persistence.db.transaction.bind(persistence.db);
      persistence.db.transaction = callback => {
        parentPort.postMessage('cancellation-entering-write-transaction');
        return transaction(callback);
      };
      const cancelled = persistence.workflows.requestCancellation(fixture.workflow.workflowId, tenantId);
      parentPort.postMessage(cancelled.state);
    }
  } finally {
    persistence.close();
  }
}

async function crashJson(root, fixture) {
  const persistence = new JsonPersistence({ rootDir: root });
  const save = persistence.checkpoints.save.bind(persistence.checkpoints);
  persistence.checkpoints.save = (...args) => {
    save(...args);
    process.kill(process.pid, 'SIGKILL');
  };
  await commit(persistence, fixture);
  throw new Error('The verification child did not stop inside the prepared journal');
}

if (!isMainThread) {
  sqliteWorker().catch(error => { setImmediate(() => { throw error; }); });
} else if (process.argv[2] === 'crash-json') {
  crashJson(process.argv[3], JSON.parse(process.argv[4])).catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
} else {
  test('combined-464 SQLite cancellation waits for an in-flight approval checkpoint and completes', { timeout: 15000 }, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-combined-464-sqlite-'));
    const filePath = path.join(root, 'verify.db');
    const persistence = new SqlitePersistence({ filePath });
    t.after(() => {
      persistence.close();
      fs.rmSync(root, { recursive: true, force: true });
    });
    const fixture = await seed(persistence);
    persistence.workflows.save(fixture.workflow, tenantId, makeScope());

    const gate = new Int32Array(new SharedArrayBuffer(4));
    const startWorker = role => new Worker(__filename, { workerData: { filePath, fixture, role, gate } });
    const resume = startWorker('resume');
    const cancel = startWorker('cancel');
    try {
      await Promise.all([once(resume, 'message'), once(cancel, 'message')]);
      const locked = once(resume, 'message');
      resume.postMessage('start');
      assert.deepEqual(await locked, ['checkpoint-write-lock-held']);
      const resumed = once(resume, 'message');
      const trying = once(cancel, 'message');
      cancel.postMessage('start');
      assert.deepEqual(await trying, ['cancellation-entering-write-transaction']);
      const cancelled = once(cancel, 'message');
      assert.equal(await Promise.race([cancelled.then(() => 'returned'), delay(100, 'waiting')]), 'waiting');
      Atomics.store(gate, 0, 1);
      Atomics.notify(gate, 0);
      assert.deepEqual(await Promise.all([resumed, cancelled]), [['resumed'], ['CANCELLED']]);
      assert.equal(persistence.workflows.findById(fixture.workflow.workflowId, tenantId).cancelRequested, true);
      await checkCommitted(persistence, fixture);
    } finally {
      Atomics.store(gate, 0, 1);
      Atomics.notify(gate, 0);
      await Promise.all([resume.terminate(), cancel.terminate()]);
    }
  });

  test('combined-464 PostgreSQL repair and approval checkpoint finish with overlapping row locks', { timeout: 15000 }, async t => {
    const schema = 'orient_464_' + randomUUID().replaceAll('-', '');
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
    const pids = new Set();
    const transaction = persistence.db.transactionWithPrincipal.bind(persistence.db);
    persistence.db.transactionWithPrincipal = (principal, work) => transaction(principal, async client => {
      await client.query("SET LOCAL lock_timeout = '3s'; SET LOCAL statement_timeout = '5s'");
      const observedClient = {
        async query(sql, params) {
          const result = await client.query(sql, params);
          if (/^SELECT (payload FROM workflows|\* FROM approvals).*FOR UPDATE$/.test(sql)) {
            assert.equal(result.rowCount, 1);
            pids.add(client.processID);
            if (pids.size === 2) gate.resolve();
            await gate.promise;
          }
          return result;
        }
      };
      return work(observedClient);
    });
    const boundedGate = setTimeout(() => gate.reject(new Error('transactions did not acquire both row locks')), 5000);
    const repair = persistence.workflows.repair(fixture.workflow, { ...scope, expectedRevision: 0, targetRevision: 1 });
    const resume = commit(persistence, fixture);
    try {
      const results = await Promise.allSettled([repair, resume]);
      for (const result of results) if (result.status === 'rejected') throw result.reason;
      assert.equal(results[0].value.checkpoint.revision, 1);
      assert.equal(pids.size, 2);
    } finally {
      clearTimeout(boundedGate);
      persistence.db.transactionWithPrincipal = transaction;
    }
    assert.equal((await persistence.workflows.findById(fixture.workflow.workflowId, tenantId, scope)).checkpoint.revision, 1);
    await checkCommitted(persistence, fixture);
  });

  test('combined-464 JSON version 2 restores both writes after the checkpoint process is killed', { timeout: 15000 }, async t => {
    const root = temporaryRoot(t);
    const persisted = new JsonPersistence({ rootDir: root });
    const fixture = await seed(persisted);
    const child = fork(__filename, ['crash-json', root, JSON.stringify(fixture)], { execArgv: [] });
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
    const [code, signal] = await once(child, 'exit');
    assert.equal(code, null);
    assert.equal(signal, 'SIGKILL');
    const journalPath = path.join(root, 'execution-aggregate-journal.json');
    const journal = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
    assert.equal(journal.version, 2);
    assert.equal(journal.state, 'prepared');
    for (const name of ['approvals.json', 'checkpoints.json']) {
      assert.ok(journal.beforeImages.some(entry => entry.name === name));
    }
    const { approvalId } = fixture.approvalConsumption;
    const read = name => JSON.parse(fs.readFileSync(path.join(root, name), 'utf8'));
    assert.equal(read('approvals.json')[approvalId].used, true);
    assert.ok(read('checkpoints.json')[fixture.snapshot.executionId]);

    const recovered = new JsonPersistence({ rootDir: root });
    assert.equal((await recovered.approvals.findById(approvalId, makeScope())).used, false);
    assert.equal(await recovered.checkpoints.findLatest(fixture.snapshot.executionId, makeScope()), null);
    assert.equal(fs.existsSync(journalPath), false);
    await commit(recovered, fixture);
    await checkCommitted(recovered, fixture);
  });
}
