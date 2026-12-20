'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const OrientRuntime = require('../../../../src/core/runtime/orient-runtime');
const { assertPersistencePrincipal, createPersistencePrincipal } = require('../../../../src/core/security/persistence-principal');

function fixture({ workflow = true, terminal = false, decision = 'approved', authorized = false, used = false } = {}) {
  const scope = { tenantId: 'local', userId: 'owner' };
  const execution = { ...scope, executionId: 'execution', status: terminal ? 'completed' : 'running',
    metadata: { pendingStepInputs: { 1: { tool: 'tool' } } } };
  const record = workflow ? { ...scope, workflowId: 'workflow', state: 'WAITING',
    metadata: { approvalBlocked: true, approvalExecutionId: 'execution', approvalId: 'approval' } } : null;
  if (record) execution.metadata.workflowId = record.workflowId;
  const events = [{ type: 'approval.challenge.persisted',
    data: { approvalId: 'approval', executionId: 'execution', step: 1, operationId: 'operation', planRevision: 1 } }];
  if (authorized) events.push({ type: 'approval.resume.authorized',
    data: { approvalId: 'approval', step: 1, planRevision: 1 } });
  const snapshot = { ...execution, events, steps: used ? [
    { status: 'running', step: 1, operationId: 'operation', planRevision: 1 }
  ] : [] };
  const calls = [];
  const checkScope = ({ persistencePrincipal }) => {
    const principal = assertPersistencePrincipal(persistencePrincipal);
    assert.equal(principal.tenantId, scope.tenantId);
    assert.equal(principal.userId, scope.userId);
  };
  const runtime = new OrientRuntime({
    ...scope, deferPersistenceStartup: true,
    toolRegistry: {}, agentOrchestrator: {},
    persistence: {
      workflows: { findAll(options) { checkScope(options); return record ? [record] : []; } },
      executions: {
        findAll(options) { checkScope(options); return [execution]; },
        findById(id, options) { checkScope(options); assert.equal(id, execution.executionId); return execution; },
        update(id, patch, options) {
          checkScope(options);
          assert.equal(id, execution.executionId);
          calls.push('blockExecution');
          Object.assign(execution, patch);
          return execution;
        }
      },
      checkpoints: { findLatest(id, options) {
        assert.equal(id, execution.executionId);
        checkScope(options);
        return { snapshot };
      } }
    },
    approvalService: {
      async getDecisionForExecution(options) {
        checkScope(options);
        assert.equal(options.approvalId, 'approval');
        return { decision: { status: decision }, used };
      },
      async getApprovedForExecution(options) { checkScope(options); return {}; }
    }
  });
  runtime.infrastructureCoordinator.start = async () => { calls.push('infrastructure'); };
  runtime.requestExecutionCoordinator.resume = async (id, options) => {
    checkScope(options);
    assert.equal(id, execution.executionId);
    assert.equal(runtime.ready, false);
    if (used) assert.equal(options.approval, undefined);
    else assert.deepEqual(options.approval, { approvalId: 'approval' });
    calls.push('resume');
    execution.status = 'completed';
    return { execution };
  };
  runtime.workflowExecutionCoordinator.reconcileApprovalResume = async (id, result, principal) => {
    checkScope({ persistencePrincipal: principal });
    assert.equal(id, execution.executionId);
    assert.equal(result.execution.status, 'completed');
    calls.push('reconcile');
    record.metadata.approvalBlocked = false;
    return true;
  };
  runtime.workflowExecutionCoordinator.findApprovalBlockedWorkflow = async (id, principal) => {
    checkScope({ persistencePrincipal: principal });
    assert.equal(id, execution.executionId);
    return record?.metadata.approvalBlocked ? record : null;
  };
  runtime.workflowExecutionCoordinator.persistApprovalWorkflow = async (instance, state, principal) => {
    checkScope({ persistencePrincipal: principal });
    assert.equal(instance, record);
    calls.push('blockWorkflow');
  };
  return { runtime, calls, record, execution, snapshot };
}

test('startup recovers an approved workflow before READY and does not repeat the scan', async () => {
  const { runtime, calls } = fixture();
  await Promise.all([runtime.start(), runtime.start()]);
  assert.equal(runtime.ready, true);
  assert.deepEqual(calls, ['infrastructure', 'resume', 'reconcile']);
  await runtime.start();
  assert.deepEqual(calls, ['infrastructure', 'resume', 'reconcile', 'infrastructure']);
});

test('startup reconciles a terminal approved execution without replaying it', async () => {
  const { runtime, calls } = fixture({ terminal: true });
  await runtime.start();
  assert.deepEqual(calls, ['infrastructure', 'reconcile']);
});

test('an approved direct execution waits for explicit resume unless already authorized', async () => {
  const untouched = fixture({ workflow: false });
  await untouched.runtime.start();
  assert.deepEqual(untouched.calls, ['infrastructure']);
  const authorized = fixture({ workflow: false, authorized: true });
  await authorized.runtime.start();
  assert.deepEqual(authorized.calls, ['infrastructure', 'resume']);
});

test('startup keeps pending or rejected workflows blocked without dispatching', async () => {
  for (const decision of [null, 'rejected']) {
    const { runtime, calls, record } = fixture({ decision });
    await runtime.start();
    assert.equal(record.metadata.approvalBlocked, true);
    assert.deepEqual(calls, ['infrastructure']);
  }
});

test('startup preserves an already-consumed approval for the existing atomic recovery path', async () => {
  const { runtime, calls } = fixture({ used: true });
  await runtime.start();
  assert.deepEqual(calls, ['infrastructure', 'resume', 'reconcile']);
});

test('incomplete terminal workflow reconciliation is recorded as recovery_blocked and stops explicit resume', async () => {
  const { runtime, calls, record } = fixture({ terminal: true });
  runtime.workflowExecutionCoordinator.reconcileApprovalResume = async () => false;
  await runtime.start();
  assert.deepEqual(calls, ['infrastructure', 'blockWorkflow']);
  assert.equal(record.metadata.recovery.status, 'recovery_blocked');
  assert.equal(record.metadata.recovery.reason.code, 'APPROVAL_WORKFLOW_RECONCILIATION_INCOMPLETE');
  const principal = createPersistencePrincipal({ tenantId: 'local', userId: 'owner', role: 'owner', sessionId: 'owner' });
  await assert.rejects(runtime.resume('execution', {}, null, principal), { code: 'APPROVAL_RECOVERY_BLOCKED' });
});

test('foreign workflows are never written and owned executions are blocked on a foreign checkpoint', async () => {
  const foreign = fixture();
  foreign.record.userId = 'different-user';
  foreign.execution.userId = 'different-user';
  await foreign.runtime.start();
  assert.deepEqual(foreign.calls, ['infrastructure']);

  const mismatched = fixture();
  mismatched.snapshot.userId = 'different-user';
  await mismatched.runtime.start();
  assert.deepEqual(mismatched.calls, ['infrastructure', 'blockExecution', 'blockWorkflow']);
  assert.equal(mismatched.execution.metadata.recovery.reason.code, 'APPROVAL_RESUME_CHECKPOINT_MISMATCH');
});
