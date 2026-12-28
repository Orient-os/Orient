'use strict';

// Internal vocabulary and pure decision policy only. No caller or model can
// obtain network consent from this module. A future trusted verifier must
// establish claim category and evidence; this code does not verify facts.
const UNCERTAIN_REASONS = Object.freeze([
  'missing_information', 'freshness_required',
  'conflicting_information', 'insufficient_evidence'
]);
const END_STATES = new Set([
  'KNOWLEDGE_ONLY', 'SEARCH_SUPPORTED', 'SEARCH_LIMITED', 'SEARCH_CONFLICT',
  'SEARCH_UNAVAILABLE', 'SEARCH_DECLINED', 'SEARCH_CANCELLED',
  'EVIDENCE_INSUFFICIENT'
]);
const MODEL_UNSURE = 'MODEL_UNSURE';
const GUARD_UNVERIFIED = 'GUARD_UNVERIFIED_PUBLIC_CLAIM';

const assessmentPattern = /^[ \t\r\n]*\{[ \t\r\n]*"unsure"[ \t\r\n]*:[ \t\r\n]*(true|false)[ \t\r\n]*,[ \t\r\n]*"reason"[ \t\r\n]*:[ \t\r\n]*"(sufficient|missing_information|freshness_required|conflicting_information|insufficient_evidence)"[ \t\r\n]*\}[ \t\r\n]*$/;

function parseKnowledgeAssessment(value) {
  if (typeof value !== 'string' || value.length > 256) return null;
  const match = assessmentPattern.exec(value);
  if (!match) return null;
  const unsure = match[1] === 'true';
  const reason = match[2];
  if (unsure ? !UNCERTAIN_REASONS.includes(reason) : reason !== 'sufficient') return null;
  return Object.freeze({unsure, reason});
}

// Internal plain records only, not arbitrary objects or model-supplied guard
// claims. Accessor-backed/inherited/extra fields are not accepted.
function fields(value, keys) {
  try {
    if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return null;
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const actual = Reflect.ownKeys(descriptors);
    if (actual.length !== keys.length || !actual.every(k => keys.includes(k))) return null;
    if (keys.some(k => !Object.hasOwn(descriptors[k], 'value'))) return null;
    return Object.fromEntries(keys.map(k => [k, descriptors[k].value]));
  } catch {
    return null;
  }
}

function assessPublicClaimEvidence(value) {
  const claim = fields(value, ['kind', 'evidence']);
  if (!claim) return null;
  if (['private_access','unsupported_action','missing_context'].includes(claim.kind)) {
    if (claim.evidence !== 'not_required') return null;
    return Object.freeze({eligible:false, suppressClaim:true, unverified:false});
  }
  if (claim.kind === 'general' && claim.evidence === 'not_required') {
    return Object.freeze({eligible:true, suppressClaim:false, unverified:false});
  }
  if (['public_current','public_access_claim'].includes(claim.kind) &&
    ['verified','unverified'].includes(claim.evidence)) {
    const unverified = claim.evidence === 'unverified';
    return Object.freeze({eligible:true, suppressClaim:unverified, unverified});
  }
  return null;
}

function decision(reasons, suppressClaim) {
  return Object.freeze({
    offer: reasons.length > 0,
    reasons: Object.freeze(reasons),
    suppressClaim,
    networkAuthorized: false
  });
}

function decideSearchOffer(value) {
  const input = fields(value, ['disposition', 'assessment', 'claim']);
  if (!input || input.disposition !== 'ANSWER_ONLY') return decision([], true);
  const guard = assessPublicClaimEvidence(input.claim);
  if (!guard || !guard.eligible) return decision([], true);
  const assessment = parseKnowledgeAssessment(input.assessment);
  const reasons = [];
  if (assessment?.unsure === true) reasons.push(MODEL_UNSURE);
  if (guard.unverified) reasons.push(GUARD_UNVERIFIED);
  // A missing/malformed model assessment cannot create a reason. A separate
  // trusted guard finding can still request an offer, never an actual search.
  return decision(reasons, !assessment || assessment.unsure || guard.suppressClaim);
}

function isWebAnswerEndState(value) {
  return END_STATES.has(value);
}

module.exports = Object.freeze({
  parseKnowledgeAssessment,
  assessPublicClaimEvidence,
  decideSearchOffer,
  isWebAnswerEndState
});
