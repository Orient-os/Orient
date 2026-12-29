'use strict';

const { isDeepStrictEqual: equal } = require('node:util');
const { createHash } = require('node:crypto');
const AppError = require('../errors/AppError');
const { PROJECT_TOOL, projectOutcome } = require('./project-outcome');

// The context reference and the reservation never come from snapshot metadata.
const pending = new WeakMap();
const proofFor = candidate => pending.get(candidate);
const json = value => JSON.parse(JSON.stringify(value));
const conflictCode = 'IDEMPOTENCY_TERMINAL_CONFLICT';

function uncertain(cause) {
  if (cause instanceof AppError && cause.recoveryRequired && cause.confirmation === 'STATUS_UNCONFIRMED') return cause;
  const conflict = cause?.code === conflictCode;
  const error = new AppError('Project state could not be confirmed. Do not retry.', 503,
    conflict ? conflictCode : 'STATUS_UNCONFIRMED');
  Object.defineProperty(error, 'cause', { value: cause });
  return Object.assign(error, { confirmation: 'STATUS_UNCONFIRMED', recoveryRequired: true,
    retryable: false });
}

// Historical V1 holds stay blocked. Only fresh V2 readback can confirm a terminal review.
const held = new WeakSet();
const isReviewHold = error => held.has(error);

function reviewHold(confirmation = 'REVIEW_REQUIRED') {
  const error = Object.assign(new AppError('Project review required', 409, 'PROJECT_REVIEW_REQUIRED'),
    { recoveryRequired: true, retryable: false, confirmation });
  held.add(error);
  return error;
}

function reviewStep(snapshot) {
  if (!Array.isArray(snapshot?.steps)) return undefined;
  return snapshot.steps.find(step => step?.tool === PROJECT_TOOL &&
    step.status === 'running' && Object.hasOwn(step, 'projectReview'));
}

function assertNoProjectReview(snapshot) {
  if (snapshot?.reviewVersion !== undefined || snapshot?.status === 'needs_review') throw reviewHold();
  if (reviewStep(snapshot)) throw uncertain();
}

async function holdProject(context, runtime, row, reconciliation) {
  const conflict = reconciliation?.status === 'conflict' && [
    'operation_intent_identity_conflict', 'operation_receipt_identity_conflict',
    'rolled_back_workspace_state_conflict'
  ].includes(reconciliation.reason);
  const reason = conflict ? 'reconciliation_conflict' : 'outcome_unknown';
  const candidate = stage(context);
  try {
    checkStart(candidate, context, row);
    pending.set(candidate, { live: context, row, reviewReason: reason });
    const receipt = await runtime.onCheckpoint({ reason: 'project_review', step: row.step,
      planRevision: row.planRevision, candidate });
    requireMatch(receipt?.status === 'needs_review' &&
      receipt.steps.at(-1).projectReview?.reason === reason);
  } catch (error) {
    throw uncertain(error);
  } finally {
    pending.delete(candidate);
  }
  throw reviewHold('REVIEW_CONFIRMED');
}

function requireMatch(ok) {
  if (!ok) throw uncertain({ code: conflictCode });
}

function checkReservation(row, expected) {
  if (!row || typeof row !== 'object') throw uncertain();
  for (const name of ['tenantId', 'executionId', 'operationId', 'step', 'tool', 'planRevision']) {
    requireMatch(row[name] === expected[name] &&
      (!row.metadata || !Object.hasOwn(row.metadata, name) || row.metadata[name] === expected[name]));
  }
  requireMatch(row.key === expected.operationId && row.tool === PROJECT_TOOL);
  // This port must not take over a revisioned reservation owned by writer 1.2.
  requireMatch(!Object.hasOwn(row, 'revision') && !Object.hasOwn(row, 'owner'));
}

function validateTransition(row, expected, status, value) {
  checkReservation(row, expected);
  requireMatch(row.id === expected.id && row.startedAt === expected.startedAt && row.status === status);
  if (!row.completedAt) throw uncertain();
  if (status === 'completed') requireMatch(row.error === null && equal(row.result, value));
  else requireMatch(row.result === null && equal(row.error, value));
}

function stage(live) {
  const agent = live.agentState;
  return Object.assign(Object.create(Object.getPrototypeOf(live)), live, {
    metadata: { ...live.metadata },
    events: [...live.events],
    observations: [...live.observations],
    steps: live.steps.map(step => ({ ...step })),
    agentState: Object.assign(Object.create(Object.getPrototypeOf(agent)), agent, {
      observations: [...agent.observations]
    })
  });
}

function decisionEventId(row) {
  const slot = [row.tenantId, row.executionId, row.planRevision, row.step, row.operationId, row.id];
  return createHash('sha256').update(JSON.stringify(slot)).digest('hex');
}

function checkStart(snapshot, context, row) {
  if (!snapshot) throw uncertain();
  const steps = snapshot.steps?.filter(s => s.step === row.step && s.planRevision === row.planRevision);
  requireMatch(snapshot.executionId === row.executionId && snapshot.tenantId === row.tenantId &&
    snapshot.userId === context.userId && steps?.length === 1 && steps[0].operationId === row.operationId &&
    steps[0].tool === PROJECT_TOOL && steps[0].status === 'running' && steps[0].projectReservationId === row.id);
}

function assertExpected(record, expected) {
  if (!expected) return;
  if (!record) throw uncertain();
  requireMatch(equal(record, expected));
}

function validateCheckpoint(receipt, candidate, row, terminal = false) {
  const { operationId } = row;
  const step = candidate.steps.find(s => s.operationId === operationId);
  if (!receipt?.snapshot || !receipt.checkpoint?.snapshot || !Array.isArray(receipt.events)) throw uncertain();
  const slot = decisionEventId(row);
  const eventId = terminal ? candidate.events.at(-1)?.id : slot;
  const expected = candidate.events.find(e => e.id === eventId);
  const events = receipt.events.filter(e => e.id === eventId);
  if (!expected || !events.length) throw uncertain();
  requireMatch(events.length === 1 && events[0].type === expected.type && events[0].executionId === row.executionId &&
    equal(events[0].data, { ...expected.data, tenantId: row.tenantId, userId: candidate.userId }) &&
    step?.projectDecision?.reservationId === row.id && step.projectDecision.eventId === slot);
  for (const snapshot of [receipt.snapshot, receipt.checkpoint.snapshot]) {
    if (terminal) requireMatch(expected.type === 'execution.completed' && snapshot.status === 'completed');
    requireMatch(snapshot.executionId === candidate.executionId && snapshot.tenantId === row.tenantId &&
      snapshot.userId === candidate.userId && equal(json(snapshot.steps), json(candidate.steps)));
  }
}

async function completeProjectRequest(context, coordinator, principal) {
  const step = context.steps.findLast(s => s.tool === PROJECT_TOOL && s.projectDecision);
  if (!step) return null;
  let candidate;
  try {
    const options = { tenantId: context.tenantId, persistencePrincipal: principal };
    const row = await coordinator.persistence.idempotency.findByKey(step.operationId, options);
    if (!row) throw uncertain();
    validateTransition(row, { ...step, id: step.projectReservationId, tenantId: context.tenantId,
      executionId: context.executionId, startedAt: row.startedAt }, 'completed', step.result);
    candidate = context.constructor.restore(context.snapshot());
    candidate.complete();
    pending.set(candidate, { live: context, row, terminal: true });
    const receipt = await coordinator.checkpoint(candidate, 'update', 'execution_completed', principal);
    validateCheckpoint(receipt, candidate, row, true);
    pending.get(candidate).acknowledge();
    return candidate;
  } catch (error) {
    throw uncertain(error);
  } finally {
    if (candidate) pending.delete(candidate);
  }
}

// Publish the working copy only after both acknowledgements. A rejected
// checkpoint must not leak a completed step into the general error handler.
async function finishProject(loop, live, runtime, row, source, plan, step, result) {
  const { step: number, planRevision, operationId, tenantId } = row;
  const candidate = stage(live);
  const outcome = projectOutcome(result, { tenantId, operationId });
  const data = { step: number, tool: PROJECT_TOOL, key: operationId };
  const start = candidate.events.length;
  const event = source === 'reconciled' ? 'idempotency.reconciled' :
    source === 'reused' ? 'idempotency.reused' : 'idempotency.completed';
  if (row.status === 'completed') {
    candidate.record(event, source === 'reconciled' ? { ...data, operationId, outcome: 'completed' } : data);
  }
  let failure, evaluation;
  if (outcome.kind !== 'verified') {
    failure = loop.recordProjectFailure(candidate, number, planRevision, result, outcome);
  } else {
    candidate.metadata.projectOutcome = outcome;
    candidate.completeStep({ ...data, result, planRevision });
    candidate.addObservation({ ...data, success: true, result });
    evaluation = loop.evaluate({ plan, step, result, stepNumber: number });
    candidate.record('evaluation.completed', { ...evaluation, step: number, tool: PROJECT_TOOL });
  }
  if (row.id) {
    const slot = decisionEventId(row);
    const target = candidate.steps.find(s => s.operationId === operationId);
    target.projectDecision = { reservationId: row.id, eventId: slot };
    candidate.events[start].id = slot;
    pending.set(candidate, { live, row });
  }
  try {
    const reason = failure ? 'step_failed' : evaluation.outcome === 'replan' ? 'replan_requested' : 'step_completed';
    const receipt = await runtime.onCheckpoint?.({ step: number, planRevision, reason, candidate });
    if (row.id) {
      validateCheckpoint(receipt, candidate, row);
      pending.get(candidate).acknowledge();
    }
  } catch (error) {
    throw uncertain(error);
  } finally {
    pending.delete(candidate);
  }
  for (const field of ['steps', 'events', 'observations', 'metadata', 'result']) live[field] = candidate[field];
  live.agentState.observations = candidate.agentState.observations;
  if (failure) throw failure;
  return evaluation;
}

module.exports = { assertNoProjectReview, isReviewHold, reviewStep, holdProject, completeProjectRequest, assertExpected, checkStart, uncertain, requireMatch, checkReservation, validateTransition, finishProject, proofFor, validateCheckpoint };
