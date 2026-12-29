'use strict';

const { assertPersistencePrincipal } = require('../security/persistence-principal');

function sanitizeProjectOutcome(outcome, status) {
  if (!outcome || typeof outcome !== 'object' || Array.isArray(outcome)) return null;
  const { kind, receiptRef } = outcome;
  if (kind === 'verified' ? status !== 'completed' : !['rolled_back', 'unknown'].includes(kind) || status !== 'failed') return null;
  const projected = { kind };
  if (kind !== 'unknown' && typeof receiptRef === 'string' && /^[a-f0-9]{64}$/.test(receiptRef)) {
    projected.receiptRef = receiptRef;
  }
  return projected;
}

function ownerProjectOutcome(outcome, status, persistencePrincipal) {
  try {
    if (assertPersistencePrincipal(persistencePrincipal).role !== 'owner') return null;
  } catch (_) {
    return null;
  }
  return sanitizeProjectOutcome(outcome, status);
}

function projectOutcomeFields(outcome, status, persistencePrincipal) {
  const projected = ownerProjectOutcome(outcome, status, persistencePrincipal);
  return projected ? { projectOutcome: projected } : {};
}

function projectReviewFields(review, status, principal, projected = false) {
  if (!review || !['running', 'needs_review'].includes(status)) return {};
  try {
    if (assertPersistencePrincipal(principal).role !== 'owner') return {};
    const { readReviewState } = require('../execution/execution-review-contract');
    const { reason, retryable } = readReviewState(projected
      ? { version: 1, status: 'needs_review', reason: review.reason, retryable: review.retryable }
      : review);
    return { review: { reason, retryable } };
  } catch {
    return {};
  }
}

module.exports = { projectReviewFields, sanitizeProjectOutcome, ownerProjectOutcome, projectOutcomeFields };
