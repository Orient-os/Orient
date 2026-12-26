'use strict';
const {
  assertRecordBelongsToPrincipal,
  assertPrincipalTenant
} = require('../security/persistence-principal');
const { isRecoveryBlocked } = require('./approved-approval-recovery');
const { hasPersonalTaskId } = require('../execution/personal-task-id');
const terminal = new Set(['completed', 'failed', 'cancelled']);
const known = new Set(['created', 'queued', 'running', 'awaiting_approval', 'paused', 'pending']);

async function statusOf(runtime, record, scope) {
  if (terminal.has(record.status)) return record.status;
  if (isRecoveryBlocked(record)) return 'recovery_blocked';
  if (record.cancellationRequested) return 'cancellation_requested';
  const ordinary = known.has(record.status) ? record.status : 'unknown';
  if (!['running', 'awaiting_approval', 'paused'].includes(ordinary)) return ordinary;
  const events = Array.isArray(record.events) ? record.events : [];
  const challenge = events.findLast((event) => event?.type === 'approval.challenge.persisted')?.data;
  if (
    !challenge ||
    challenge.executionId !== record.executionId ||
    !challenge.approvalId ||
    !Number.isInteger(challenge.step) ||
    challenge.step < 1
  )
    return ordinary;
  const pending = record.metadata?.pendingStepInputs?.[challenge.step];
  if (
    !pending ||
    (pending.operationId ?? null) !== (challenge.operationId ?? null) ||
    Number(challenge.planRevision ?? 1) !== Number(record.metadata.planRevision ?? 1)
  )
    return ordinary;
  if (
    (challenge.userId && challenge.userId !== scope.persistencePrincipal.userId) ||
    (challenge.tenantId && challenge.tenantId !== scope.tenantId)
  )
    return 'unknown';

  // Read the decision through the existing principal-aware API. No resume,
  // cancellation, raw error, approval ID or operation details are exposed.
  if (
    runtime.persistenceCapabilities &&
    !runtime.persistenceCapabilities.capabilities?.['approval.durable']?.enabled
  )
    return 'unknown';
  const decision = await runtime.getDecisionForExecution({
    ...scope,
    executionId: record.executionId,
    approvalId: challenge.approvalId
  });
  if (
    !decision ||
    decision.approvalId !== challenge.approvalId ||
    decision.executionId !== record.executionId ||
    decision.tenantId !== scope.tenantId
  )
    return 'unknown';
  if (decision.used) return ordinary === 'awaiting_approval' ? 'unknown' : ordinary;
  if (decision.decision?.status === 'rejected') return 'approval_rejected';
  if (!(Date.parse(decision.expiresAt) > Date.now())) return 'approval_expired';
  if (decision.decision?.status === 'approved') return 'approved_waiting_resume';
  return decision.decision ? 'unknown' : 'awaiting_approval';
}

async function project(runtime, records, principal) {
  const p = assertPrincipalTenant(principal, runtime.tenantId);
  if (p.role !== 'user') throw new Error('USER_AUTH_REQUIRED');
  const scope = { tenantId: runtime.tenantId, persistencePrincipal: p };
  const items = [];
  for (const record of records) {
    if (
      (record.tenantId ?? record.metadata?.tenantId ?? 'local') !== scope.tenantId ||
      (record.metadata?.tenantId != null && record.metadata.tenantId !== scope.tenantId) ||
      !assertRecordBelongsToPrincipal(record, p)
    )
      throw new Error('USER_TASK_SCOPE_INVALID');
    if (!hasPersonalTaskId(record)) continue;
    const updated = Date.parse(record.updatedAt);
    items.push({
      executionId: record.executionId,
      status: await statusOf(runtime, record, scope),
      updatedAt: Number.isFinite(updated) ? new Date(updated).toISOString() : null
    });
  }
  return items;
}
module.exports = { project };
