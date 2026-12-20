'use strict';

const {
  assertPrincipalTenant,
  assertRecordBelongsToPrincipal
} = require('../../core/security/persistence-principal');

function assertStepStartPrincipal(snapshot, { tenantId, persistencePrincipal }) {
  const principal = assertPrincipalTenant(persistencePrincipal, tenantId);
  if (snapshot.tenantId !== principal.tenantId) {
    throw Object.assign(new Error('Checkpoint tenant mismatch'), { code: 'TENANT_PERSISTENCE_MISMATCH' });
  }
  assertRecordBelongsToPrincipal(snapshot, principal, { forWrite: true });
  return principal;
}

function assertConsumableStepApproval(approval, snapshot, tenantId, consumption) {
  const usedAt = new Date().toISOString();
  const { approvalId, step, planRevision, tool, operationId } = consumption;
  const currentStep = snapshot.steps?.find(candidate => candidate.status === 'running' &&
    candidate.step === step && candidate.planRevision === planRevision &&
    candidate.tool === tool && candidate.operationId === operationId);
  if (!currentStep || !approval || approval.approvalId !== approvalId ||
      approval.executionId !== snapshot.executionId || approval.tenantId !== tenantId ||
      approval.step !== step || approval.planRevision !== planRevision || approval.tool !== tool ||
      (approval.metadata?.operationId && approval.metadata.operationId !== operationId) ||
      approval.used || approval.decision?.status !== 'approved' ||
      !(Date.parse(approval.expiresAt) > Date.parse(usedAt))) {
    throw Object.assign(new Error('Approval could not be consumed for this checkpoint'), {
      code: 'APPROVAL_CONSUME_FAILED', status: 409
    });
  }
  return usedAt;
}

module.exports = { assertStepStartPrincipal, assertConsumableStepApproval };
