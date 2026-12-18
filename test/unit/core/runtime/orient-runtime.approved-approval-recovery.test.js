'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const OrientRuntime = require('../../../../src/core/runtime/orient-runtime');

function fixture(shared, userId = 'local') {
  const runtime = new OrientRuntime({
    toolRegistry: { requireAuthorization() {} },
    agentOrchestrator: { async plan() { return { plan: { steps: [] }, validation: { valid: true, steps: [] } }; } },
    tenantId: 'tenant-a', userId
  });
  Object.assign(runtime, {
    lifecycleState: 'CREATED', ready: false, startPromise: null, startFailure: null,
    tenantId: 'tenant-a',
    persistence: {
      executions: {
        async findAll({ tenantId, userId: scopedUserId, includeUnowned = false } = {}) {
          const executionUserIds = [userId, shared.execution.userId, shared.execution.metadata?.userId]
            .filter(value => value !== null && value !== undefined && value !== '');
          const matchesUser = !scopedUserId || executionUserIds.some(value => String(value) === String(scopedUserId));
          const isUnowned = executionUserIds.length === 0;
          return tenantId === 'tenant-a' && (matchesUser || (includeUnowned && isUnowned)) ? [{
            executionId: 'execution-a',
            tenantId: 'tenant-a',
            userId: shared.execution.userId ?? userId,
            workflowId: shared.workflow.workflowId,
            status: shared.execution.status,
            metadata: { tenantId: 'tenant-a', userId: shared.execution.metadata?.userId ?? userId, workflowId: shared.workflow.workflowId }
          }] : [];
        }
      },
      checkpoints: {
        async findLatest(executionId, { tenantId } = {}) {
          return {
            snapshot: {
              executionId,
              tenantId,
              userId,
              metadata: { tenantId, userId },
              events: [{ type: 'approval.challenge.persisted', data: { approvalId: 'approval-a' } }]
            }
          };
        }
      }
    },
    persistenceCapabilities: null,
    infrastructureCoordinator: { async start() { return { started: true, recovered: 0 }; } },
    workflowRepository: {
      async findByApprovalExecutionId({ executionId, tenantId, userId: scopedUserId } = {}) {
        if (tenantId !== 'tenant-a' || executionId !== shared.workflow.metadata.approvalExecutionId ||
            shared.workflow.metadata.approvalBlocked !== true) return null;
        const ids = [shared.workflow.userId, shared.workflow.metadata?.userId]
          .filter(value => value !== null && value !== undefined && value !== '');
        if (scopedUserId && ids.length === 0) return { identityFailureCode: 'WORKFLOW_USER_ID_MISSING' };
        if (scopedUserId && ids.some(value => String(value) !== String(scopedUserId))) {
          return { identityFailureCode: 'WORKFLOW_USER_ID_MISMATCH' };
        }
        return { ...shared.workflow, metadata: { ...shared.workflow.metadata } };
      },
      async findAll({ tenantId, userId: scopedUserId, includeUnowned = false } = {}) {
        const workflowUserIds = [shared.workflow.userId, shared.workflow.metadata?.userId]
          .filter(value => value !== null && value !== undefined && value !== '');
        const matchesUser = !scopedUserId || workflowUserIds.some(value => String(value) === String(scopedUserId));
        const isUnowned = workflowUserIds.length === 0;
        return tenantId === 'tenant-a' && shared.workflow.metadata.approvalBlocked &&
          (matchesUser || (includeUnowned && isUnowned))
          ? [{ ...shared.workflow, metadata: { ...shared.workflow.metadata } }] : [];
      }
    },
    approvalService: {
      async getDecisionForExecution({ approvalId, executionId, tenantId }) {
        return shared.approval.approvalId === approvalId && shared.approval.executionId === executionId && shared.approval.tenantId === tenantId
          ? { ...shared.approval } : null;
      },
      async decide({ approvalId, executionId, decision, actorId }) {
        shared.approval.decision = { status: decision, actorId };
        return { approvalId, executionId, decision: shared.approval.decision };
      },
      async getApprovedForExecution({ approvalId, executionId, tenantId }) {
        const a = shared.approval;
        return a.approvalId === approvalId && a.executionId === executionId &&
          a.tenantId === tenantId && a.decision?.status === 'approved' && !a.used ? { ...a } : null;
      }
    },
    requestExecutionCoordinator: {
      async resume(executionId, options) {
        shared.resumeCalls++;
        shared.resumeOptions.push({ executionId, options });
        shared.execution.status = 'completed';
        return { execution: { executionId, status: 'completed' }, result: { ok: true } };
      }
    },
    workflowExecutionCoordinator: {
      async reconcileApprovalResume(_id, result) {
        if (result.execution.status === 'completed') {
          shared.workflow.state = 'COMPLETED';
          shared.workflow.metadata.approvalBlocked = false;
          shared.workflow.metadata.approvalDecisionStatus = 'approved';
        }
        return true;
      }
    },
    assertReady() {}, requirePersistenceCapability() {}
  });
  return runtime;
}
function state() {
  return {
    execution: { status: 'running' },
    approval: { approvalId: 'approval-a', executionId: 'execution-a', tenantId: 'tenant-a', decision: null, used: false },
    workflow: { workflowId: 'workflow-a', tenantId: 'tenant-a', userId: 'local', state: 'WAITING',
      metadata: { approvalBlocked: true, approvalExecutionId: 'execution-a', approvalId: 'approval-a' } },
    resumeCalls: 0, resumeOptions: []
  };
}

test('startup resumes an approved workflow stranded by interruption once and reaches terminal state', async () => {
  const shared = state();
  const beforeCrash = fixture(shared);
  beforeCrash.lifecycleState = 'READY';
  await beforeCrash.decideApproval({ approvalId: 'approval-a', executionId: 'execution-a', decision: 'approved', actorId: 'owner-a' });
  assert.equal(shared.approval.decision.status, 'approved');
  assert.equal(shared.workflow.metadata.approvalBlocked, true);
  assert.equal(shared.resumeCalls, 0);

  await fixture(shared).start();
  assert.equal(shared.resumeCalls, 1);
  assert.equal(shared.resumeOptions[0].options.approval.approvalId, 'approval-a');
  assert.equal(shared.workflow.state, 'COMPLETED');
  assert.equal(shared.workflow.metadata.approvalBlocked, false);
  assert.equal(shared.execution.status, 'completed');

  await fixture(shared).start();
  assert.equal(shared.resumeCalls, 1);
});

test('normal approval followed by explicit resume still executes exactly once', async () => {
  const shared = state();
  const runtime = fixture(shared);
  runtime.lifecycleState = 'READY';
  await runtime.decideApproval({ approvalId: 'approval-a', executionId: 'execution-a', decision: 'approved', actorId: 'owner-a' });
  const result = await runtime.resume('execution-a', { approval: { approvalId: 'approval-a' } });
  assert.equal(result.execution.status, 'completed');
  assert.equal(shared.resumeCalls, 1);
  assert.equal(shared.workflow.metadata.approvalBlocked, false);
});

test('startup does not recover an approval belonging to another runtime user', async () => {
  const shared = state();
  shared.workflow.userId = 'user-b';
  await fixture(shared, 'user-a').start();
  assert.equal(shared.resumeCalls, 0);
  assert.equal(shared.workflow.metadata.approvalBlocked, true);
});

test('already-ready Runtime performs its first recovery scan once', async () => {
  const shared = state();
  const ownerRuntime = fixture(shared);
  ownerRuntime.lifecycleState = 'READY';
  await ownerRuntime.decideApproval({ approvalId: 'approval-a', executionId: 'execution-a', decision: 'approved', actorId: 'owner-a' });

  const restarted = fixture(shared);
  restarted.lifecycleState = 'READY';
  await restarted.start();
  assert.equal(shared.resumeCalls, 1);
  assert.equal(shared.workflow.metadata.approvalBlocked, false);
  await restarted.start();
  assert.equal(shared.resumeCalls, 1);
});

test('recovery sends an already-consumed approved decision through checkpoint idempotency reconciliation', async () => {
  const shared = state();
  shared.approval.decision = { status: 'approved', actorId: 'owner-a' };
  shared.approval.used = true;
  await fixture(shared).start();
  assert.equal(shared.resumeCalls, 1);
  assert.equal(shared.resumeOptions[0].options.approval, undefined);
  assert.equal(shared.workflow.metadata.approvalBlocked, false);
});

test('startup recovers an approved direct execution when no workflow snapshot exists', async () => {
  const shared = state();
  shared.approval.decision = { status: 'approved', actorId: 'owner-a' };
  shared.workflow.metadata.approvalBlocked = false;
  const runtime = fixture(shared);
  runtime.persistence = {
    executions: {
      async findAll({ tenantId }) {
        return tenantId === 'tenant-a'
          ? [{ executionId: 'execution-a', tenantId: 'tenant-a', userId: 'local', status: 'running' }]
          : [];
      }
    },
    checkpoints: {
      async findLatest(executionId, { tenantId }) {
        assert.equal(executionId, 'execution-a');
        assert.equal(tenantId, 'tenant-a');
        return {
          snapshot: {
            executionId,
            tenantId,
            userId: 'local',
            metadata: { pendingStepInputs: { 1: { tool: 'danger.write', operationId: 'operation-a' } } },
            events: [{ type: 'approval.challenge.persisted', data: { approvalId: 'approval-a' } }]
          }
        };
      }
    }
  };

  await runtime.start();
  assert.equal(shared.resumeCalls, 1);
  assert.equal(shared.workflow.metadata.approvalBlocked, false);
  assert.equal(shared.resumeOptions[0].options.approval.approvalId, 'approval-a');
});


test('approval recovery is scanned once at startup and does not rescan on later start calls', async () => {
  const shared = state();
  shared.workflow.metadata.approvalBlocked = false;
  const runtime = fixture(shared);
  runtime.lifecycleState = 'CREATED';

  await runtime.start();
  assert.equal(shared.resumeCalls, 0);

  shared.workflow.metadata.approvalBlocked = true;
  shared.approval.decision = { status: 'approved', actorId: 'owner-a' };
  await runtime.start();

  assert.equal(shared.resumeCalls, 0);
  assert.equal(shared.workflow.metadata.approvalBlocked, true);
});


test('one failed recovery candidate is durably blocked without preventing Runtime readiness', async () => {
  const shared = state();
  shared.workflow.metadata.approvalBlocked = false;
  const runtime = fixture(shared);
  let enumerations = 0;
  let updates = 0;
  let execution = {
    executionId: 'execution-a',
    tenantId: 'tenant-a',
    userId: 'local',
    status: 'running',
    metadata: { tenantId: 'tenant-a', userId: 'local' }
  };
  runtime.persistence = {
    executions: {
      async findAll() {
        enumerations++;
        return [{ ...execution, metadata: { ...execution.metadata } }];
      },
      async update(executionId, patch, { tenantId } = {}) {
        assert.equal(executionId, 'execution-a');
        assert.equal(tenantId, 'tenant-a');
        updates++;
        execution = { ...execution, ...patch, metadata: { ...patch.metadata } };
        return execution;
      }
    },
    checkpoints: {
      async findLatest(executionId) {
        return {
          snapshot: {
            executionId,
            tenantId: 'tenant-a',
            userId: 'local',
            events: [{ type: 'approval.challenge.persisted', data: { approvalId: 'approval-a' } }]
          }
        };
      }
    }
  };
  runtime.approvalService.getDecisionForExecution = async () => {
    throw Object.assign(new Error('approval repository temporarily unavailable'), {
      code: 'APPROVAL_STORE_READ_FAILED'
    });
  };

  await assert.doesNotReject(runtime.start());
  assert.equal(runtime.lifecycleState, 'READY');
  assert.equal(runtime.ready, true);
  assert.equal(execution.metadata.recovery?.status, 'recovery_blocked');
  assert.equal(execution.metadata.recovery?.reason?.code, 'APPROVAL_STORE_READ_FAILED');
  assert.equal(updates, 1);
  assert.equal(shared.resumeCalls, 0);

  await runtime.start();
  assert.equal(enumerations, 1);
  assert.equal(shared.resumeCalls, 0);
});


test('workflow and checkpoint approval challenge mismatch blocks the execution', async () => {
  const shared = state();
  const runtime = fixture(shared);
  const execution = {
    executionId: 'execution-a',
    tenantId: 'tenant-a',
    userId: 'local',
    status: 'running',
    metadata: { tenantId: 'tenant-a', userId: 'local' }
  };
  let saved = null;
  runtime.workflowRepository.save = async value => { saved = value; };
  runtime.persistence = {
    executions: {
      async findAll() { return [execution]; },
      async update(_id, patch) { execution.metadata = patch.metadata; return execution; }
    },
    checkpoints: {
      async findLatest() {
        return { snapshot: {
          executionId: 'execution-a',
          tenantId: 'tenant-a',
          userId: 'local',
          events: [{ type: 'approval.challenge.persisted', data: { approvalId: 'different-approval' } }]
        } };
      }
    }
  };

  await assert.doesNotReject(runtime.start());
  assert.equal(execution.metadata.recovery.status, 'recovery_blocked');
  assert.equal(execution.metadata.recovery.reason.code, 'APPROVAL_RESUME_CHALLENGE_MISMATCH');
  assert.equal(saved.metadata.recovery.status, 'recovery_blocked');
  assert.equal(shared.resumeCalls, 0);
});


test('owner cancellation permanently disables a recovery-blocked execution', async () => {
  const shared = state();
  const runtime = fixture(shared);
  let execution = {
    executionId: 'execution-a',
    tenantId: 'tenant-a',
    userId: 'local',
    status: 'running',
    cancellationRequested: false,
    metadata: { tenantId: 'tenant-a', userId: 'local', recovery: {
      status: 'recovery_blocked',
      reason: { code: 'APPROVAL_STORE_READ_FAILED' }
    } }
  };
  runtime.persistence = {
    executions: {
      async requestCancellation() {
        execution = { ...execution, cancellationRequested: true, cancellationReason: 'owner_rejected' };
        return execution;
      },
      async update(_id, patch) {
        execution = { ...execution, ...patch };
        return execution;
      }
    }
  };
  runtime.workflowExecutionCoordinator.cancelApprovalWorkflow = async () => false;

  const result = await runtime.cancelExecution('execution-a', { reason: 'owner_rejected' });
  assert.equal(result.cancellationRequested, true);
  assert.equal(execution.metadata.recovery.status, 'cancel_requested');
  assert.equal(shared.resumeCalls, 0);
});


test('a failed recovery candidate does not prevent later candidates from recovering', async () => {
  const shared = state();
  shared.workflow.metadata.approvalBlocked = false;
  const executions = [
    { executionId: 'execution-a', tenantId: 'tenant-a', userId: 'local', status: 'running', metadata: { tenantId: 'tenant-a', userId: 'local' } },
    { executionId: 'execution-b', tenantId: 'tenant-a', userId: 'local', status: 'running', metadata: { tenantId: 'tenant-a', userId: 'local' } }
  ];
  const runtime = fixture(shared);
  runtime.persistence = {
    executions: {
      async findAll() { return executions; },
      async update(id, patch) {
        const current = executions.find(item => item.executionId === id);
        current.metadata = patch.metadata;
        return current;
      }
    },
    checkpoints: {
      async findLatest(id) {
        return { snapshot: {
          executionId: id,
          tenantId: 'tenant-a',
          userId: 'local',
          events: [{ type: 'approval.challenge.persisted', data: {
            approvalId: id === 'execution-a' ? 'approval-a' : 'approval-b'
          } }]
        } };
      }
    }
  };
  runtime.approvalService.getDecisionForExecution = async ({ executionId }) => {
    if (executionId === 'execution-a') {
      throw Object.assign(new Error('temporary approval read failure'), { code: 'APPROVAL_STORE_READ_FAILED' });
    }
    return { decision: { status: 'approved' }, used: false };
  };
  runtime.approvalService.getApprovedForExecution = async () => ({ approvalId: 'approval-b' });

  await assert.doesNotReject(runtime.start());
  assert.equal(executions[0].metadata.recovery.status, 'recovery_blocked');
  assert.equal(shared.resumeCalls, 1);
});

test('blocked recovery executions are included in the owner approval inbox as cancel-only entries', async () => {
  const shared = state();
  const runtime = fixture(shared);
  runtime.approvalService.listPending = async () => [];
  runtime.persistence = {
    executions: {
      async findAll() {
        return [{
          executionId: 'execution-blocked',
          tool: 'danger.write',
          status: 'running',
          metadata: { recovery: { status: 'recovery_blocked', reason: { code: 'APPROVAL_STORE_READ_FAILED' } } }
        }];
      }
    }
  };

  const inbox = await runtime.listPendingApprovals({ limit: 10 });
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].executionId, 'execution-blocked');
  assert.equal(inbox[0].recoveryBlocked, true);
  assert.equal(inbox[0].recoveryReason, 'APPROVAL_STORE_READ_FAILED');
});

test('missing execution user identity is rejected instead of defaulting to local', async () => {
  const shared = state();
  shared.workflow.metadata.approvalBlocked = false;
  const runtime = fixture(shared);
  const execution = {
    executionId: 'execution-a',
    tenantId: 'tenant-a',
    userId: null,
    status: 'running',
    metadata: { tenantId: 'tenant-a' }
  };
  runtime.persistence = {
    executions: {
      async findAll() { return [execution]; },
      async update(_id, patch) { execution.metadata = patch.metadata; return execution; }
    },
    checkpoints: {
      async findLatest() {
        return { snapshot: {
          executionId: 'execution-a',
          tenantId: 'tenant-a',
          events: [{ type: 'approval.challenge.persisted', data: { approvalId: 'approval-a' } }]
        } };
      }
    }
  };

  await assert.doesNotReject(runtime.start());
  assert.equal(execution.metadata.recovery, undefined, 'unknown execution ownership must not be mutated');
  assert.equal(shared.resumeCalls, 0, 'an execution without a verified user identity must never resume');
});


test('failed recovery block metadata write falls back to durable cancellation and owner visibility', async () => {
  const shared = state();
  shared.workflow.metadata.approvalBlocked = false;
  let checkpointReads = 0;
  const execution = {
    executionId: 'execution-a',
    tenantId: 'tenant-a',
    userId: 'local',
    status: 'running',
    cancellationRequested: false,
    cancellationReason: null,
    metadata: { tenantId: 'tenant-a', userId: 'local' }
  };
  const persistence = {
    executions: {
      async findAll() { return [{ ...execution, metadata: { ...execution.metadata } }]; },
      async update() { throw Object.assign(new Error('execution metadata write failed'), { code: 'EXECUTION_STORAGE_WRITE_FAILED' }); },
      async requestCancellation(_id, reason, { recoveryWriteFailureCode } = {}) {
        execution.cancellationRequested = true;
        execution.cancellationReason = reason;
        execution.metadata = {
          ...execution.metadata,
          ...(recoveryWriteFailureCode ? { approvalRecoveryWriteFailureCode: recoveryWriteFailureCode } : {})
        };
        return { ...execution, metadata: { ...execution.metadata } };
      }
    },
    checkpoints: {
      async findLatest() {
        checkpointReads++;
        return { snapshot: {
          executionId: 'execution-a',
          tenantId: 'tenant-a',
          userId: 'local',
          events: [{ type: 'approval.challenge.persisted', data: { approvalId: 'approval-a' } }]
        } };
      }
    }
  };
  const runtime = fixture(shared);
  runtime.persistence = persistence;
  runtime.approvalService.getDecisionForExecution = async () => {
    throw Object.assign(new Error('approval store read failed'), { code: 'APPROVAL_STORE_READ_FAILED' });
  };

  await assert.doesNotReject(runtime.start());
  assert.equal(execution.cancellationRequested, true);
  assert.match(execution.cancellationReason, /^approval_recovery_blocked:APPROVAL_STORE_READ_FAILED$/);

  const restarted = fixture(shared);
  restarted.persistence = persistence;
  await assert.doesNotReject(restarted.start());
  assert.equal(checkpointReads, 1, 'the durable cancellation fallback prevents recovery on a later process start');

  restarted.approvalService.listPending = async () => [];
  const inbox = await restarted.listPendingApprovals({ limit: 10 });
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].recoveryBlocked, true);
  assert.equal(inbox[0].recoveryReason, 'APPROVAL_STORE_READ_FAILED');
  assert.equal(inbox[0].recoveryWriteFailureCode, 'EXECUTION_STORAGE_WRITE_FAILED');
});


test('expired approval recovery blocks the workflow when expiry reconciliation returns false', async () => {
  const shared = state();
  shared.approval.decision = { status: 'approved', actorId: 'owner-a' };
  const runtime = fixture(shared);
  let expiryReconciliationCalls = 0;
  runtime.workflowExecutionCoordinator.findApprovalBlockedWorkflow = async () => shared.workflow;
  runtime.workflowExecutionCoordinator.expireApprovalWorkflow = async () => {
    expiryReconciliationCalls++;
    return false;
  };
  runtime.approvalService.getApprovedForExecution = async () => {
    throw Object.assign(new Error('approval expired'), { code: 'APPROVAL_EXPIRED' });
  };
  runtime.persistence = {
    executions: {
      async findAll() {
        return [{
          executionId: 'execution-a',
          tenantId: 'tenant-a',
          userId: 'local',
          status: 'running',
          metadata: { tenantId: 'tenant-a', userId: 'local' }
        }];
      },
      async requestCancellation() {
        return { cancellationRequested: true };
      }
    },
    checkpoints: {
      async findLatest() {
        return { snapshot: {
          executionId: 'execution-a',
          tenantId: 'tenant-a',
          userId: 'local',
          events: [{ type: 'approval.challenge.persisted', data: { approvalId: 'approval-a' } }]
        } };
      }
    }
  };
  runtime.workflowRepository.save = async value => {
    shared.workflow = { ...value, metadata: { ...value.metadata } };
    return shared.workflow;
  };

  await runtime.start();

  assert.equal(expiryReconciliationCalls, 1);
  assert.equal(shared.workflow.state, 'WAITING');
  assert.equal(shared.workflow.metadata.approvalBlocked, true);
  assert.equal(shared.workflow.metadata.recovery?.status, 'recovery_blocked');
  assert.equal(shared.workflow.metadata.recovery?.reason?.code, 'APPROVAL_EXPIRY_RECOVERY_INCOMPLETE');
  assert.equal(shared.resumeCalls, 0);
});


test('workflow recovery blocks when its execution checkpoint belongs to a different user', async () => {
  const shared = state();
  shared.approval.decision = { status: 'approved', actorId: 'owner-a' };
  const runtime = fixture(shared);
  const foreignExecution = {
    executionId: 'execution-a',
    tenantId: 'tenant-a',
    userId: 'user-b',
    status: 'running',
    metadata: { tenantId: 'tenant-a', userId: 'user-b' }
  };
  runtime.persistence = {
    executions: {
      async findAll({ tenantId }) {
        assert.equal(tenantId, 'tenant-a');
        return [foreignExecution];
      },
      async update(_executionId, patch) {
        Object.assign(foreignExecution, patch);
        return foreignExecution;
      }
    },
    checkpoints: {
      async findLatest(executionId, { tenantId }) {
        assert.equal(executionId, 'execution-a');
        assert.equal(tenantId, 'tenant-a');
        return { snapshot: {
          executionId,
          tenantId,
          userId: 'user-b',
          events: [{ type: 'approval.challenge.persisted', data: { approvalId: 'approval-a' } }]
        } };
      }
    }
  };
  runtime.workflowRepository.save = async workflow => {
    shared.workflow = { ...workflow, metadata: { ...workflow.metadata } };
    return shared.workflow;
  };

  await assert.doesNotReject(runtime.start());

  assert.equal(shared.resumeCalls, 0, 'a workflow must not resume when its checkpoint identity conflicts');
  assert.equal(shared.workflow.metadata.recovery?.status, 'recovery_blocked');
  assert.equal(shared.workflow.metadata.recovery?.reason?.code, 'APPROVAL_RESUME_EXECUTION_USER_ID_MISMATCH');
});


test('workflow-only recovery blocks when its execution belongs to another user without a checkpoint challenge', async () => {
  const shared = state();
  shared.approval.decision = { status: 'approved', actorId: 'owner-a' };
  shared.workflow.metadata.userId = 'user-b';
  const runtime = fixture(shared);
  const foreignExecution = {
    executionId: 'execution-a',
    tenantId: 'tenant-a',
    userId: 'user-b',
    status: 'running',
    metadata: { tenantId: 'tenant-a', userId: 'user-b' }
  };
  runtime.persistence = {
    executions: {
      async findAll({ tenantId }) {
        assert.equal(tenantId, 'tenant-a');
        return [foreignExecution];
      },
      async update(_executionId, patch) {
        Object.assign(foreignExecution, patch);
        return foreignExecution;
      }
    },
    checkpoints: {
      async findLatest(executionId, { tenantId }) {
        assert.equal(executionId, 'execution-a');
        assert.equal(tenantId, 'tenant-a');
        return { snapshot: { executionId, tenantId, userId: 'user-b', events: [] } };
      }
    }
  };
  runtime.workflowRepository.save = async workflow => {
    shared.workflow = { ...workflow, metadata: { ...workflow.metadata } };
    return shared.workflow;
  };

  await assert.doesNotReject(runtime.start());

  assert.equal(shared.resumeCalls, 0, 'workflow-only recovery must not resume an execution owned by another user');
  assert.equal(shared.workflow.state, 'WAITING');
  assert.equal(shared.workflow.metadata.recovery?.status, undefined, 'foreign workflow state must remain untouched');
});

test('HTTP resume refuses executions durably marked recovery_blocked', async () => {
  const shared = state();
  const runtime = fixture(shared);
  runtime.persistence = {
    executions: {
      async findById(executionId, { tenantId }) {
        assert.equal(executionId, 'execution-a');
        assert.equal(tenantId, 'tenant-a');
        return {
          executionId,
          tenantId,
          userId: 'local',
          status: 'running',
          metadata: {
            recovery: {
              status: 'recovery_blocked',
              reason: { code: 'APPROVAL_RESUME_USER_ID_MISMATCH' }
            }
          }
        };
      }
    }
  };

  await assert.rejects(
    runtime.resume('execution-a', { approval: { approvalId: 'approval-a' } }),
    error => error?.code === 'APPROVAL_RECOVERY_BLOCKED'
  );
  assert.equal(shared.resumeCalls, 0, 'a blocked execution must not reach the resume coordinator');
});

test('approval recovery never resumes an execution already durably marked recovery_blocked', async () => {
  const shared = state();
  shared.approval.decision = { status: 'approved', actorId: 'owner-a' };
  const runtime = fixture(shared);
  const blockedExecution = {
    executionId: 'execution-a',
    tenantId: 'tenant-a',
    userId: 'local',
    status: 'running',
    metadata: {
      tenantId: 'tenant-a',
      userId: 'local',
      recovery: { status: 'recovery_blocked', reason: { code: 'APPROVAL_RESUME_USER_ID_MISMATCH' } }
    }
  };
  runtime.persistence = {
    executions: {
      async findAll() { return [blockedExecution]; },
      async update(_id, patch) {
        blockedExecution.metadata = patch.metadata;
        return blockedExecution;
      }
    },
    checkpoints: {
      async findLatest() {
        return { snapshot: {
          executionId: 'execution-a',
          tenantId: 'tenant-a',
          userId: 'local',
          events: [{ type: 'approval.challenge.persisted', data: { approvalId: 'approval-a' } }]
        } };
      }
    }
  };
  runtime.workflowRepository.save = async workflow => {
    shared.workflow = { ...workflow, metadata: { ...workflow.metadata } };
    return shared.workflow;
  };

  await assert.doesNotReject(runtime.start());

  assert.equal(shared.resumeCalls, 0, 'recovery must not bypass the durable execution block');
  assert.equal(shared.workflow.state, 'WAITING');
  assert.equal(shared.workflow.metadata.recovery?.status, 'recovery_blocked');
  assert.equal(shared.workflow.metadata.recovery?.reason?.code, 'APPROVAL_RECOVERY_BLOCKED');
});

test('approval recovery reports a failed workflow block write after execution block persistence', async () => {
  const shared = state();
  shared.approval.decision = { status: 'approved', actorId: 'owner-a' };
  const runtime = fixture(shared);
  const execution = {
    executionId: 'execution-a',
    tenantId: 'tenant-a',
    userId: 'local',
    status: 'running',
    metadata: { tenantId: 'tenant-a', userId: 'local' }
  };
  runtime.persistence = {
    executions: {
      async findAll() { return [execution]; },
      async findById() { return execution; },
      async update(_id, patch) {
        execution.metadata = patch.metadata;
        return execution;
      }
    },
    checkpoints: {
      async findLatest() {
        return { snapshot: {
          executionId: 'execution-a',
          tenantId: 'tenant-a',
          userId: 'local',
          events: [{ type: 'approval.challenge.persisted', data: { approvalId: 'approval-a' } }]
        } };
      }
    }
  };
  runtime.approvalService.getDecisionForExecution = async () => {
    throw Object.assign(new Error('approval lookup failed'), { code: 'APPROVAL_STORE_READ_FAILED' });
  };
  runtime.workflowRepository.save = async () => {
    throw Object.assign(new Error('workflow block write failed'), { code: 'WORKFLOW_STORE_WRITE_FAILED' });
  };

  await assert.doesNotReject(runtime.start());

  assert.equal(execution.metadata.recovery?.status, 'recovery_blocked');
  assert.equal(runtime.approvalRecoveryFailure, 'WORKFLOW_STORE_WRITE_FAILED');
  assert.equal(shared.resumeCalls, 0);
});

test('workflow approval recovery blocks when no matching durable execution record exists', async () => {
  const shared = state();
  shared.approval.decision = { status: 'approved', actorId: 'owner-a' };
  const runtime = fixture(shared);
  let checkpointReads = 0;
  runtime.persistence = {
    executions: {
      async findAll({ tenantId }) {
        assert.equal(tenantId, 'tenant-a');
        return [];
      },
      async findById() { return null; }
    },
    checkpoints: {
      async findLatest() {
        checkpointReads++;
        return null;
      }
    }
  };
  runtime.workflowRepository.save = async workflow => {
    shared.workflow = { ...workflow, metadata: { ...workflow.metadata } };
    return shared.workflow;
  };

  await assert.doesNotReject(runtime.start());

  assert.equal(checkpointReads, 0, 'a missing execution must not trigger a checkpoint lookup');
  assert.equal(shared.resumeCalls, 0, 'a workflow without a matching execution must never resume');
  assert.equal(shared.workflow.state, 'WAITING');
  assert.equal(shared.workflow.metadata.recovery?.status, 'recovery_blocked');
  assert.equal(shared.workflow.metadata.recovery?.reason?.code, 'APPROVAL_RESUME_EXECUTION_NOT_FOUND');
});

test('failed execution recovery-block write must cancel execution even when workflow save succeeds', async () => {
  const shared = state();
  shared.approval.decision = { status: 'approved', actorId: 'owner-a' };
  let execution = {
    executionId: 'execution-a',
    tenantId: 'tenant-a',
    userId: 'local',
    status: 'running',
    cancellationRequested: false,
    metadata: { tenantId: 'tenant-a', userId: 'local' }
  };
  const persistence = {
    executions: {
      async findAll({ tenantId }) {
        assert.equal(tenantId, 'tenant-a');
        return [{ ...execution, metadata: { ...execution.metadata } }];
      },
      async update() {
        throw Object.assign(new Error('execution recovery block write failed'), {
          code: 'EXECUTION_BLOCK_WRITE_FAILED'
        });
      },
      async requestCancellation(executionId, reason, { tenantId, recoveryWriteFailureCode } = {}) {
        assert.equal(executionId, 'execution-a');
        assert.equal(reason, 'approval_recovery_blocked:APPROVAL_STORE_READ_FAILED');
        assert.equal(tenantId, 'tenant-a');
        assert.equal(recoveryWriteFailureCode, 'EXECUTION_BLOCK_WRITE_FAILED');
        execution = {
          ...execution,
          cancellationRequested: true,
          cancellationReason: reason,
          metadata: { ...execution.metadata, approvalRecoveryWriteFailureCode: recoveryWriteFailureCode }
        };
        return execution;
      }
    },
    checkpoints: {
      async findLatest(executionId, { tenantId } = {}) {
        return {
          snapshot: {
            executionId,
            tenantId,
            userId: 'local',
            metadata: { tenantId, userId: 'local' },
            events: [{ type: 'approval.challenge.persisted', data: { approvalId: 'approval-a' } }]
          }
        };
      }
    }
  };
  const firstRuntime = fixture(shared);
  firstRuntime.persistence = persistence;
  firstRuntime.workflowRepository.save = async workflow => {
    shared.workflow = { ...workflow, metadata: { ...workflow.metadata } };
    return shared.workflow;
  };
  firstRuntime.approvalService.getDecisionForExecution = async () => {
    throw Object.assign(new Error('approval decision read failed'), {
      code: 'APPROVAL_STORE_READ_FAILED'
    });
  };

  await firstRuntime.start();

  const restartedRuntime = fixture(shared);
  restartedRuntime.persistence = persistence;
  await restartedRuntime.start();

  assert.deepEqual({
    cancellationRequested: execution.cancellationRequested,
    cancellationReason: execution.cancellationReason,
    workflowRecoveryStatus: shared.workflow.metadata.recovery?.status,
    approvalRecoveryFailure: firstRuntime.approvalRecoveryFailure,
    resumeCalls: shared.resumeCalls
  }, {
    cancellationRequested: true,
    cancellationReason: 'approval_recovery_blocked:APPROVAL_STORE_READ_FAILED',
    workflowRecoveryStatus: 'recovery_blocked',
    approvalRecoveryFailure: 'EXECUTION_BLOCK_WRITE_FAILED',
    resumeCalls: 0
  });
});


test('workflow with missing user identity cannot be resumed from a matching execution record', async () => {
  const shared = state();
  shared.approval.decision = { status: 'approved', actorId: 'owner-a' };
  shared.workflow.userId = null;
  const runtime = fixture(shared, 'local');

  await runtime.start();

  assert.equal(shared.resumeCalls, 0, 'workflow identity failure must survive execution candidate reconciliation');
  assert.equal(shared.workflow.metadata.recovery?.status, undefined, 'unknown workflow ownership must not be mutated');
});


test('startup reconciles an already-completed approved execution instead of marking it missing', async () => {
  const shared = state();
  shared.approval.decision = { status: 'approved', actorId: 'owner-a' };
  shared.execution.status = 'completed';
  const runtime = fixture(shared);
  const completedExecution = {
    executionId: 'execution-a',
    tenantId: 'tenant-a',
    userId: 'local',
    status: 'completed',
    completedAt: '2026-12-13T20:00:00.000Z',
    result: { ok: true },
    metadata: { tenantId: 'tenant-a', userId: 'local' }
  };
  let reconciled = null;
  runtime.persistence = {
    executions: {
      async findAll({ tenantId }) {
        assert.equal(tenantId, 'tenant-a');
        return [completedExecution];
      }
    },
    checkpoints: {
      async findLatest(executionId, { tenantId }) {
        assert.equal(executionId, 'execution-a');
        assert.equal(tenantId, 'tenant-a');
        return { snapshot: {
          executionId,
          tenantId,
          userId: 'local',
          events: [{ type: 'approval.challenge.persisted', data: { approvalId: 'approval-a' } }]
        } };
      }
    }
  };
  runtime.workflowExecutionCoordinator.reconcileApprovalResume = async (executionId, result) => {
    reconciled = { executionId, result };
    shared.workflow.state = 'COMPLETED';
    shared.workflow.metadata.approvalBlocked = false;
    return true;
  };

  await runtime.start();

  assert.equal(reconciled?.executionId, 'execution-a');
  assert.equal(reconciled?.result?.execution?.status, 'completed');
  assert.equal(shared.resumeCalls, 0, 'a completed execution must be reconciled without replaying resume');
  assert.equal(shared.workflow.state, 'COMPLETED');
  assert.equal(shared.workflow.metadata.approvalBlocked, false);
  assert.equal(shared.workflow.metadata.recovery?.status, undefined);
});


test('startup recovery never writes or cancels another runtime user execution', async () => {
  const shared = state();
  const runtime = fixture(shared, 'user-a');
  const foreignWorkflow = {
    workflowId: 'workflow-user-b',
    tenantId: 'tenant-a',
    userId: 'user-b',
    state: 'WAITING',
    metadata: {
      userId: 'user-b',
      approvalBlocked: true,
      approvalExecutionId: 'execution-user-b',
      approvalId: 'approval-user-b'
    }
  };
  const foreignExecution = {
    executionId: 'execution-user-b',
    tenantId: 'tenant-a',
    userId: 'user-b',
    status: 'running',
    cancellationRequested: false,
    metadata: { tenantId: 'tenant-a', userId: 'user-b' }
  };
  const enumerationScopes = [];
  const executionWrites = [];
  const cancellations = [];
  const workflowWrites = [];

  runtime.workflowRepository = {
    async findAll(options = {}) {
      enumerationScopes.push({ kind: 'workflow', ...options });
      return [{ ...foreignWorkflow, metadata: { ...foreignWorkflow.metadata } }];
    },
    async save(value) {
      workflowWrites.push(value);
      return value;
    }
  };
  runtime.persistence = {
    executions: {
      async findAll(options = {}) {
        enumerationScopes.push({ kind: 'execution', ...options });
        return [{ ...foreignExecution, metadata: { ...foreignExecution.metadata } }];
      },
      async findById() {
        return { ...foreignExecution, metadata: { ...foreignExecution.metadata } };
      },
      async update(id, patch, options = {}) {
        executionWrites.push({ id, patch, options });
        return { ...foreignExecution, ...patch };
      },
      async requestCancellation(id, reason, options = {}) {
        cancellations.push({ id, reason, options });
        return { ...foreignExecution, cancellationRequested: true, cancellationReason: reason };
      }
    },
    checkpoints: {
      async findLatest(executionId) {
        return { snapshot: {
          executionId,
          tenantId: 'tenant-a',
          userId: 'user-b',
          metadata: { userId: 'user-b' },
          events: [{ type: 'approval.challenge.persisted', data: { approvalId: 'approval-user-b' } }]
        } };
      }
    }
  };

  await runtime.start();

  assert.deepEqual(enumerationScopes, [
    { kind: 'workflow', tenantId: 'tenant-a', userId: 'user-a', includeUnowned: true },
    { kind: 'execution', tenantId: 'tenant-a', userId: 'user-a', includeUnowned: true }
  ]);
  assert.equal(executionWrites.length, 0, 'foreign execution must never receive recovery metadata');
  assert.equal(cancellations.length, 0, 'foreign execution must never be cancelled by this runtime');
  assert.equal(workflowWrites.length, 0, 'foreign workflow must never be marked recovery-blocked');
  assert.equal(foreignExecution.cancellationRequested, false);
  assert.equal(foreignWorkflow.metadata.recovery, undefined);
});


test('unknown-identity workflow remains a blocked recovery candidate and never resumes its matching execution', async () => {
  const shared = state();
  shared.approval.decision = { status: 'approved', actorId: 'owner-a' };
  shared.workflow.userId = null;
  shared.workflow.metadata.userId = null;
  const runtime = fixture(shared, 'local');
  await runtime.start();
  assert.equal(shared.resumeCalls, 0, 'an execution linked to a workflow without verified ownership must not resume');
  assert.equal(runtime.approvalRecoveryFailure, 'APPROVAL_RESUME_WORKFLOW_USER_ID_MISSING');
});


test('recovery records an identity-mismatched workflow against its owned execution for the owner inbox', async () => {
  const shared = state();
  shared.workflow.userId = 'user-b';
  shared.workflow.metadata.userId = 'user-b';
  const runtime = fixture(shared, 'local');
  const execution = {
    executionId: 'execution-a', tenantId: 'tenant-a', userId: 'local',
    status: 'running', metadata: { tenantId: 'tenant-a', userId: 'local' }
  };
  runtime.persistence.executions.findAll = async () => [execution];
  runtime.persistence.executions.update = async (_id, patch) => {
    Object.assign(execution, patch);
    return execution;
  };
  runtime.persistence.checkpoints.findLatest = async () => ({
    snapshot: {
      executionId: 'execution-a', tenantId: 'tenant-a', userId: 'local',
      metadata: { userId: 'local' },
      events: [{ type: 'approval.challenge.persisted', data: { approvalId: 'approval-a' } }]
    }
  });
  runtime.approvalService.listPending = async () => [];
  await runtime.start();
  assert.equal(shared.resumeCalls, 0, 'identity mismatch must block the candidate before resume');
  assert.equal(execution.metadata.recovery?.status, 'recovery_blocked');
  assert.equal(execution.metadata.recovery?.reason?.code, 'APPROVAL_RESUME_WORKFLOW_USER_ID_MISMATCH');
  const inbox = await runtime.listPendingApprovals();
  assert.equal(inbox[0]?.executionId, 'execution-a');
  assert.equal(inbox[0]?.recoveryBlocked, true);
  assert.equal(inbox[0]?.recoveryReason, 'APPROVAL_RESUME_WORKFLOW_USER_ID_MISMATCH');
});

test('expired approval cancellation carries the current runtime user scope', async () => {
  const shared = state();
  shared.approval.decision = { status: 'approved', actorId: 'owner-a' };
  shared.workflow.userId = 'user-a';
  shared.workflow.metadata.userId = 'user-a';
  const runtime = fixture(shared, 'user-a');
  let cancellation = null;
  let expired = null;
  runtime.persistence.executions.requestCancellation = async (id, reason, options) => {
    cancellation = { id, reason, options };
    return { executionId: id, cancellationRequested: true };
  };
  runtime.approvalService.getApprovedForExecution = async () => {
    throw Object.assign(new Error('approval expired'), { code: 'APPROVAL_EXPIRED' });
  };
  runtime.workflowExecutionCoordinator.findApprovalBlockedWorkflow = async () => shared.workflow;
  runtime.workflowExecutionCoordinator.expireApprovalWorkflow = async (...args) => {
    expired = args;
    return { workflowId: 'workflow-a' };
  };
  await runtime.start();
  assert.deepEqual(cancellation, {
    id: 'execution-a', reason: 'approval_expired',
    options: { tenantId: 'tenant-a', userId: 'user-a' }
  });
  assert.deepEqual(expired, ['execution-a', 'approval-a']);
});


test('startup requests unowned workflow records and blocks a linked execution when workflow identity is missing', async () => {
  const shared = state();
  shared.approval.decision = { status: 'approved', actorId: 'owner-a' };
  shared.workflow.userId = null;
  shared.workflow.metadata.userId = null;
  const runtime = fixture(shared, 'local');
  await runtime.start();
  assert.equal(shared.resumeCalls, 0, 'a linked execution cannot resume when its workflow has no verified owner');
  assert.equal(runtime.approvalRecoveryFailure, 'APPROVAL_RESUME_WORKFLOW_USER_ID_MISSING');
});

test('startup does not resume a user execution when its linked workflow is filtered as another user', async () => {
  const shared = state();
  shared.approval.decision = { status: 'approved', actorId: 'owner-a' };
  shared.workflow.userId = 'user-b';
  shared.workflow.metadata.userId = 'user-b';
  const runtime = fixture(shared, 'user-a');
  await runtime.start();
  assert.equal(shared.resumeCalls, 0, 'a linked workflow outside the runtime user scope must block recovery');
  assert.equal(runtime.approvalRecoveryFailure, 'APPROVAL_RESUME_WORKFLOW_USER_ID_MISMATCH');
});


test('owner approval inbox exposes recovery failures that could not be persisted to an owned record', async () => {
  const shared = state();
  const runtime = fixture(shared, 'local');
  runtime.approvalService = { listPending: async () => [] };
  runtime.approvalRecoveryFailure = 'APPROVAL_RESUME_WORKFLOW_USER_ID_MISSING';
  runtime.persistence.executions.findAll = async () => [];
  runtime.workflowRepository.findAll = async () => [];
  const items = await runtime.listPendingApprovals();
  assert.equal(items.length, 1);
  assert.equal(items[0].executionId, 'runtime-recovery-diagnostic');
  assert.equal(items[0].recoveryBlocked, true);
  assert.equal(items[0].recoveryReason, 'APPROVAL_RESUME_WORKFLOW_USER_ID_MISSING');
});

test('recovery cancellation preserves the original identity failure code when the metadata write fails', async () => {
  const shared = state();
  shared.workflow.userId = null;
  shared.workflow.metadata.userId = null;
  const runtime = fixture(shared, 'local');
  let cancellation = null;
  runtime.persistence.executions.update = async () => {
    throw Object.assign(new Error('execution metadata write failed'), { code: 'EXECUTION_WRITE_FAILED' });
  };
  runtime.persistence.executions.requestCancellation = async (id, reason, options) => {
    cancellation = { id, reason, options };
    return { executionId: id, cancellationRequested: true };
  };
  await runtime.start();
  assert.equal(cancellation?.reason, 'approval_recovery_blocked:APPROVAL_RESUME_WORKFLOW_USER_ID_MISSING');
  assert.equal(cancellation?.options?.userId, 'local');
  assert.equal(runtime.approvalRecoveryFailure, 'EXECUTION_WRITE_FAILED');
});
