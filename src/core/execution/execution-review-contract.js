'use strict';

// Internal vocabulary only. A valid pair or code cannot prove an effect,
// authorize a dispatch, release a reservation or confirm a durable write.
const rejectionCodes = new Set([
  'authorization_denied', 'policy_blocked', 'validation_rejected', 'final_check_rejected'
]);
const noCode = code => code === null;
const decisionRules = new Map([
  ['completed', new Map([['verified', noCode]])],
  ['failed', new Map([['rolled_back', noCode], ['rejected_before_effect', isRejectionCode]])],
  ['needs_review', new Map([['outcome_unknown', noCode], ['reconciliation_conflict', noCode]])]
]);
const fields = ['version', 'status', 'reason', 'retryable'];

function isOutcomePair(status, reason) {
  return decisionRules.get(status)?.has(reason) === true;
}

function isRejectionCode(code) {
  return rejectionCodes.has(code);
}

// This checks the three fields together. Evidence must be verified by the caller.
function isOutcomeDecision(status, reason, decisionCode) {
  const accepts = decisionRules.get(status)?.get(reason);
  return accepts !== undefined && accepts(decisionCode);
}

function invalid(code = 'REVIEW_STATE_INVALID') {
  return Object.assign(new TypeError('Invalid execution review state'), { code });
}

function readReviewState(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value) ||
      Object.getPrototypeOf(value) !== Object.prototype) throw invalid();

  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (Reflect.ownKeys(descriptors).length !== fields.length) throw invalid();
  for (const key of fields) {
    if (!Object.hasOwn(descriptors, key) || !descriptors[key].enumerable ||
        !Object.hasOwn(descriptors[key], 'value')) throw invalid();
  }
  const reason = descriptors.reason.value;
  // The four-field review shape never carries a rejection code.
  if (descriptors.version.value !== 1 || descriptors.status.value !== 'needs_review' ||
      descriptors.retryable.value !== false || !isOutcomeDecision('needs_review', reason, null)) {
    throw invalid();
  }
  return Object.freeze({ version: 1, status: 'needs_review', reason, retryable: false });
}

function createReviewState({ currentStatus, reason, decisionCode = null } = {}) {
  if (currentStatus !== 'running') throw invalid('REVIEW_STATE_INVALID_TRANSITION');
  if (!isOutcomeDecision('needs_review', reason, decisionCode)) throw invalid();
  return readReviewState({ version: 1, status: 'needs_review', reason, retryable: false });
}

function assertReviewStateUnchanged(current, requested) {
  const state = readReviewState(current);
  let next;
  try {
    next = readReviewState(requested);
  } catch {
    throw invalid('REVIEW_STATE_TERMINAL_CONFLICT');
  }
  if (next.reason !== state.reason) throw invalid('REVIEW_STATE_TERMINAL_CONFLICT');
  return state;
}

function reviewReplayDecision(value) {
  readReviewState(value);
  return Object.freeze({ allowed: false, retryable: false, reason: 'needs_review' });
}

module.exports = {
  isOutcomePair, isRejectionCode, isOutcomeDecision, createReviewState, readReviewState,
  assertReviewStateUnchanged, reviewReplayDecision
};
