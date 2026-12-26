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

module.exports = { sanitizeProjectOutcome, ownerProjectOutcome, projectOutcomeFields };
