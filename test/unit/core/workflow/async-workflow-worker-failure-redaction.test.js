const test = require('node:test');
const assert = require('node:assert/strict');
const AsyncWorkflowWorker = require('../../../../src/core/workflow/async-workflow-worker');
const WorkflowDefinition = require('../../../../src/core/workflow/workflow-definition');
const WorkflowInstance = require('../../../../src/core/workflow/workflow-instance');
const SqliteDatabase = require('../../../../src/infrastructure/persistence/sqlite/sqlite-database');
const { SqliteWorkflowRepository } = require('../../../../src/infrastructure/persistence/sqlite/workflow.repository');

function definition() {
  return new WorkflowDefinition({
    id: 'async-worker-redaction-v1',
    version: 1,
    name: 'Async worker redaction',
    steps: [{ id: 'work', tool: 'work' }]
  });
}

async function runFailingAsyncWorkerTick(error) {
  const db = new SqliteDatabase(':memory:');
  const repository = new SqliteWorkflowRepository(db);
  try {
    const instance = new WorkflowInstance({ definition: definition(), workflowId: 'wf-async-redaction' });
    instance.transition('QUEUED');
    instance.transition('RUNNING');
    const lease = {
      workflowId: instance.workflowId,
      leaseId: 'lease-async-redaction',
      workerId: 'worker-async-redaction',
      instance,
      previousState: 'QUEUED'
    };
    const emitted = [];
    const scheduler = {
      leaseDurationMs: 30000,
      async leaseAsync() { return lease; },
      async renewAsync() { return lease; },
      async assertCurrentAsync() { return true; },
      async persistAsync(workflow) { return repository.save(workflow); },
      async releaseAsync() { return true; },
      async retryAsync() { return false; }
    };
    const worker = new AsyncWorkflowWorker({
      scheduler,
      workerId: 'worker-async-redaction',
      eventSink: event => { emitted.push(event); },
      executor: async () => { throw error; }
    });

    const completed = await worker.tick();
    const stored = repository.findById(instance.workflowId);
    return { completed, stored, emitted, storedText: JSON.stringify(stored) };
  } finally {
    db.close();
  }
}

test('async worker persists a redacted step failure snapshot', async () => {
  const { completed, stored, emitted, storedText } = await runFailingAsyncWorkerTick(
    Object.assign(new Error('private async worker failure detail'), { code: 'TOOL_TIMEOUT' })
  );

  assert.equal(completed.state, 'FAILED');
  assert.deepEqual(stored.steps.work.error, { code: 'TOOL_TIMEOUT', message: '[redacted]' });
  assert.doesNotMatch(storedText, /private async worker failure detail/);

  const failureEvent = emitted.find(event => event.type === 'workflow.step.failed');
  assert.equal(failureEvent.payload.error.message, 'private async worker failure detail');
  assert.equal(completed.steps.work.error.message, 'private async worker failure detail');
});

test('async worker maps an unknown failure code to WORKFLOW_STEP_FAILED in the stored snapshot', async () => {
  const { stored, storedText } = await runFailingAsyncWorkerTick(
    Object.assign(new Error('private async worker failure detail'), { code: 'PRIVATE_CODE' })
  );

  assert.deepEqual(stored.steps.work.error, { code: 'WORKFLOW_STEP_FAILED', message: '[redacted]' });
  assert.doesNotMatch(storedText, /private async worker failure detail/);
});

test('persisted snapshot redacts retry and compensation lastError messages while the instance keeps them', () => {
  const db = new SqliteDatabase(':memory:');
  try {
    const repository = new SqliteWorkflowRepository(db);
    const instance = new WorkflowInstance({ definition: definition(), workflowId: 'wf-retry-redaction' });
    instance.transition('QUEUED');
    instance.transition('RUNNING');
    instance.markStepRunning('work');
    instance.markStepFailed('work', Object.assign(new Error('private async worker failure detail'), { code: 'TOOL_TIMEOUT' }));
    instance.retry.lastError = { code: 'TOOL_TIMEOUT', message: 'private async worker failure detail' };
    instance.compensation.lastError = { code: 'COMPENSATION_FAILED', message: 'private async worker failure detail' };

    repository.save(instance);

    const stored = repository.findById('wf-retry-redaction');
    assert.deepEqual(stored.steps.work.error, { code: 'TOOL_TIMEOUT', message: '[redacted]' });
    assert.deepEqual(stored.retry.lastError, { code: 'TOOL_TIMEOUT', message: '[redacted]' });
    assert.deepEqual(stored.compensation.lastError, { code: 'WORKFLOW_STEP_FAILED', message: '[redacted]' });
    assert.doesNotMatch(JSON.stringify(stored), /private async worker failure detail/);
    assert.equal(instance.steps.work.error.message, 'private async worker failure detail');
    assert.equal(instance.retry.lastError.message, 'private async worker failure detail');
    assert.equal(instance.compensation.lastError.message, 'private async worker failure detail');
  } finally {
    db.close();
  }
});
