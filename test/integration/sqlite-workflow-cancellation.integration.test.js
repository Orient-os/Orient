'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const SqlitePersistence = require('../../src/infrastructure/persistence/sqlite/sqlite-persistence');
const { tenantId, makeScope, seed, commit, checkCommitted } = require('../helpers/approval-step-start-fixture');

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
      if (typeof persistence.workflows.requestCancellation !== 'function') {
        throw new Error('SQLite does not expose durable workflow cancellation');
      }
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

if (!isMainThread) {
  sqliteWorker().catch(error => { setImmediate(() => { throw error; }); });
} else {
  test('SQLite cancellation waits for an in-flight approval checkpoint and completes', { timeout: 15000 }, async t => {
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
}
