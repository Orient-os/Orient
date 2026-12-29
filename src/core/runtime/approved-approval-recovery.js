'use strict';

const {
  assertRecordBelongsToPrincipal,
  createPersistencePrincipal
} = require('../security/persistence-principal');

const { isReviewHold } = require('../execution/project-confirmation');
const terminalStatuses = new Set(['completed', 'failed', 'cancelled']);

function recoveryError(code) {
  return Object.assign(new Error(code), { code });
}

function isRecoveryBlocked(record) {
  return record?.metadata?.recovery?.status === 'recovery_blocked' ||
    String(record?.cancellationReason || '').startsWith('approval_recovery_blocked:');
}

function belongsToPrincipal(record, principal) {
  if (!record || (record.tenantId ?? record.metadata?.tenantId) !== principal.tenantId ||
      (record.metadata?.tenantId && record.metadata.tenantId !== principal.tenantId)) return false;
  try {
    return Boolean(assertRecordBelongsToPrincipal(record, principal));
  } catch (error) {
    if (error.code === 'PERSISTENCE_IDENTITY_CONFLICT') return false;
    throw error;
  }
}

function checkpointApproval(snapshot) {
  const events = Array.isArray(snapshot?.events) ? snapshot.events : [];
  const index = events.findLastIndex(event => event.type === 'approval.challenge.persisted');
  if (index === -1) return null;
  const { approvalId, executionId, step, operationId, planRevision } = events[index].data || {};
  if (!approvalId || executionId !== snapshot.executionId) return null;
  // A direct request still needs an explicit resume. A durable authorization
  // proves that the original request crossed that boundary before the restart.
  const resumeAuthorized = events.slice(index + 1).some(event =>
    event.type === 'approval.resume.authorized' &&
    event.data?.step === step && event.data?.planRevision === planRevision &&
    (event.data?.approvalId === approvalId ||
      (operationId && event.data?.operationId === operationId &&
        event.data?.source === 'started_operation_reconciliation'))
  );
  const operationStarted = operationId && snapshot.steps?.some(record =>
    record.status === 'running' && record.step === step && record.planRevision === planRevision &&
    record.operationId === operationId
  );
  return { approvalId, resumeAuthorized, operationStarted };
}

async function runApprovedApprovalResumes(runtime) {
  const { tenantId, userId, persistence, workflowRepository, approvalService, workflowExecutionCoordinator } = runtime;
  const executions = persistence?.executions;
  const checkpoints = persistence?.checkpoints;
  if (!runtime.approvalRecoveryEnabled || typeof approvalService?.getDecisionForExecution !== 'function' ||
      !executions?.findAll || !checkpoints?.findLatest) return;

  // This is a server-internal storage scope, never an authenticated HTTP session.
  const persistencePrincipal = createPersistencePrincipal({ tenantId, userId, role: 'owner', sessionId: 'startup-approval-recovery' });
  const scope = { tenantId, persistencePrincipal };
  const workflowRecords = await workflowRepository?.findAll?.(scope) ?? [];
  const candidates = new Map();

  for (const workflow of workflowRecords) {
    const metadata = workflow?.metadata;
    if (metadata?.approvalBlocked !== true || !metadata.approvalExecutionId || !metadata.approvalId ||
        !belongsToPrincipal(workflow, persistencePrincipal)) continue;
    const candidate = candidates.get(metadata.approvalExecutionId);
    if (candidate) {
      candidate.ambiguousWorkflow = true;
    } else {
      candidates.set(metadata.approvalExecutionId, { workflow, approvalId: metadata.approvalId });
    }
  }

  for (const execution of await executions.findAll(scope)) {
    if (!belongsToPrincipal(execution, persistencePrincipal)) continue;
    const executionId = execution.executionId;
    const candidate = candidates.get(executionId);
    if (candidate) {
      candidate.execution = execution;
    } else if (executionId && !terminalStatuses.has(execution.status) && !isRecoveryBlocked(execution)) {
      candidates.set(executionId, { execution });
    }
  }

  for (const [executionId, candidate] of candidates) {
    const { execution, workflow } = candidate;
    if (execution?.status === 'needs_review' || isRecoveryBlocked(workflow) || isRecoveryBlocked(execution) ||
        (execution?.cancellationRequested && !terminalStatuses.has(execution.status))) continue;

    let approvalId = candidate.approvalId;
    try {
      if (!terminalStatuses.has(execution?.status)) {
        const checkpoint = execution ? await checkpoints.findLatest(executionId, scope) : null;
        const snapshot = checkpoint?.snapshot;
        const challenge = snapshot?.executionId === executionId ? checkpointApproval(snapshot) : null;
        if (!workflow && (!challenge?.resumeAuthorized || !belongsToPrincipal(snapshot, persistencePrincipal))) continue;
        approvalId ??= challenge?.approvalId;
        if (!approvalId) continue;
        const decision = await approvalService.getDecisionForExecution({ executionId, approvalId, ...scope });
        if (decision?.decision?.status !== 'approved') continue;

        if (candidate.ambiguousWorkflow || !belongsToPrincipal(snapshot, persistencePrincipal) ||
            challenge?.approvalId !== approvalId) throw recoveryError('APPROVAL_RESUME_CHECKPOINT_MISMATCH');

        const linkedWorkflowId = execution.workflowId ?? execution.metadata?.workflowId ??
          snapshot.workflowId ?? snapshot.metadata?.workflowId;
        if (linkedWorkflowId && linkedWorkflowId !== workflow?.workflowId) {
          throw recoveryError('APPROVAL_RESUME_WORKFLOW_NOT_IN_SCOPE');
        }

        if (workflow && !await isCurrentWorkflow(executionId, workflow, workflowExecutionCoordinator, persistencePrincipal)) continue;
        if (decision.used && !challenge.operationStarted) {
          throw recoveryError('APPROVAL_RESUME_OPERATION_NOT_STARTED');
        }
        if (!decision.used) {
          const approved = await approvalService.getApprovedForExecution({ executionId, approvalId, ...scope });
          if (!approved) continue;
        }
        // The existing coordinator holds the durable lease and lets AgentLoop
        // consume the approval atomically with the step-start checkpoint.
        const result = await runtime.requestExecutionCoordinator.resume(executionId, {
          persistencePrincipal,
          ...(decision.used ? {} : { approval: { approvalId } })
        });
        if (!terminalStatuses.has(result?.execution?.status)) {
          throw recoveryError('APPROVAL_RESUME_RECOVERY_INCOMPLETE');
        }
        await reconcileWorkflow(executionId, workflow, result, workflowExecutionCoordinator, persistencePrincipal);
      } else if (workflow) {
        const decision = await approvalService.getDecisionForExecution({ executionId, approvalId, ...scope });
        if (decision?.decision?.status !== 'approved') continue;
        if (candidate.ambiguousWorkflow) throw recoveryError('APPROVAL_WORKFLOW_RECONCILIATION_INCOMPLETE');
        await reconcileWorkflow(executionId, workflow, { execution, result: execution.result ?? null },
          workflowExecutionCoordinator, persistencePrincipal);
      }
    } catch (error) {
      if (isReviewHold(error)) continue;
      if (!workflow && !approvalId) continue;
      if (['CHECKPOINT_RESUME_LEASE_UNAVAILABLE', 'CHECKPOINT_RESUME_LEASE_LOST'].includes(error?.code)) continue;
      await markRecoveryBlocked(runtime, candidate, executionId, approvalId, error, scope);
    }
  }
}

async function isCurrentWorkflow(executionId, workflow, coordinator, principal) {
  const current = await coordinator.findApprovalBlockedWorkflow(executionId, principal);
  return current?.workflowId === workflow.workflowId &&
    current.metadata?.approvalId === workflow.metadata.approvalId;
}

async function reconcileWorkflow(executionId, workflow, result, coordinator, principal) {
  if (!workflow || !await isCurrentWorkflow(executionId, workflow, coordinator, principal)) return;
  if (await coordinator.reconcileApprovalResume(executionId, result, principal)) return;
  if (await coordinator.findApprovalBlockedWorkflow(executionId, principal)) {
    throw recoveryError('APPROVAL_WORKFLOW_RECONCILIATION_INCOMPLETE');
  }
}

async function markRecoveryBlocked(runtime, { execution, workflow, ambiguousWorkflow }, executionId, approvalId, error, scope) {
  const { persistencePrincipal } = scope;
  const coordinator = runtime.workflowExecutionCoordinator;
  const executions = runtime.persistence.executions;
  const code = /^[A-Z0-9_]{1,100}$/.test(error?.code || '') ? error.code : 'APPROVAL_RESUME_RECOVERY_FAILED';
  const recovery = { status: 'recovery_blocked', reason: { code }, blockedAt: new Date().toISOString() };
  const current = execution && await executions.findById(executionId, scope);
  let persisted = false;
  if (belongsToPrincipal(current, persistencePrincipal) && !terminalStatuses.has(current.status)) {
    try {
      const saved = await executions.update(executionId, { metadata: { ...current.metadata, recovery } }, scope);
      persisted = isRecoveryBlocked(saved);
    } catch (writeError) {
      if (!executions.requestCancellation) throw writeError;
    }
    if (!persisted && executions.requestCancellation) {
      const cancelled = await executions.requestCancellation(executionId, 'approval_recovery_blocked:' + code, scope);
      persisted = isRecoveryBlocked(cancelled);
    }
  }

  const latestWorkflow = workflow && !ambiguousWorkflow &&
    await coordinator.findApprovalBlockedWorkflow(executionId, persistencePrincipal);
  if (latestWorkflow?.workflowId === workflow?.workflowId &&
      latestWorkflow?.metadata?.approvalId === approvalId &&
      belongsToPrincipal(latestWorkflow, persistencePrincipal)) {
    latestWorkflow.metadata = { ...latestWorkflow.metadata, recovery };
    await coordinator.persistApprovalWorkflow(latestWorkflow, latestWorkflow.state, persistencePrincipal);
    persisted = true;
  }

  if (!persisted) throw Object.assign(recoveryError('APPROVAL_RECOVERY_BLOCK_PERSIST_FAILED'), { cause: error });
}

module.exports = { runApprovedApprovalResumes, isRecoveryBlocked };
