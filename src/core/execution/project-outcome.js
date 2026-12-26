'use strict';

const crypto = require('node:crypto');
const AppError = require('../errors/AppError');

const PROJECT_TOOL = 'project.execute_change';
const unknownOutcome = () => ({ kind: 'unknown' });
const receiptAmbiguities = new WeakSet();

function markReceiptAmbiguity(error) {
  if (error && typeof error === 'object' && !error.recoveryRequired &&
      !['EXECUTION_CANCELLATION_REQUESTED', 'CHECKPOINT_RESUME_LEASE_LOST',
        'CHECKPOINT_RESUME_LEASE_RENEWAL_UNSUPPORTED', 'APPROVAL_NOT_APPROVED',
        'APPROVAL_EXPIRED', 'APPROVAL_REQUIRED'].includes(error.code)) {
    receiptAmbiguities.add(error);
  }
}

function isReceiptAmbiguity(error) {
  return error && typeof error === 'object' && receiptAmbiguities.has(error);
}

function projectReceiptRef(tenantId, operationId) {
  return crypto.createHash('sha256').update(tenantId + '\0' + operationId).digest('hex');
}

// Only the canonical project tool is entitled to produce this classification.
// Reuse also verifies the reference against the already scoped operation.
function projectOutcome(result, identity = null) {
  const outcome = result?.projectOutcome;
  if (!outcome || !['verified', 'rolled_back'].includes(outcome.kind) ||
      typeof outcome.receiptRef !== 'string' || !/^[a-f0-9]{64}$/.test(outcome.receiptRef)) return unknownOutcome();
  if (identity && (typeof identity.tenantId !== 'string' || !identity.tenantId ||
      typeof identity.operationId !== 'string' || !identity.operationId ||
      outcome.receiptRef !== projectReceiptRef(identity.tenantId, identity.operationId))) return unknownOutcome();
  if (outcome.kind === 'verified' &&
      (result.status !== 'verified' || result.verification?.status !== 'passed' || result.verification?.failed !== 0)) return unknownOutcome();
  if (outcome.kind === 'rolled_back' &&
      (result.status !== 'failed' || result.rollback?.rolledBack !== true || !Array.isArray(result.rollback?.restored))) return unknownOutcome();
  return { kind: outcome.kind, receiptRef: outcome.receiptRef };
}

function withProjectOutcome(result, outcome) {
  const serialized = typeof result?.toJSON === 'function' ? result.toJSON() : result;
  return { ...(serialized && typeof serialized === 'object' ? serialized : {}), projectOutcome: outcome };
}

function outcomeFromReceipt(receipt, tenantId, operationId) {
  if (!receipt || receipt.operationId !== operationId || receipt.tenantId !== tenantId ||
      !['verified', 'rolled_back'].includes(receipt.outcome)) return unknownOutcome();
  return projectOutcome(withProjectOutcome(receipt.result, {
    kind: receipt.outcome, receiptRef: projectReceiptRef(tenantId, operationId)
  }), { tenantId, operationId });
}

function projectOutcomeError(outcome, executionId) {
  const rolledBack = outcome.kind === 'rolled_back';
  const error = new AppError(
    rolledBack ? 'Project verification failed; the changes were restored.' : 'Project outcome could not be verified; do not repeat the request.',
    409,
    rolledBack ? 'PROJECT_EXECUTION_ROLLED_BACK' : 'PROJECT_EXECUTION_OUTCOME_UNKNOWN'
  );
  error.projectOutcome = outcome;
  error.executionId = executionId;
  return error;
}

module.exports = { PROJECT_TOOL, projectOutcome, withProjectOutcome, outcomeFromReceipt, projectOutcomeError, markReceiptAmbiguity, isReceiptAmbiguity };
