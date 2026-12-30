'use strict';

// V2 reviews are immutable projections. They never restore a runnable V1 context.
const { createHash } = require('node:crypto');
const { isDeepStrictEqual: equal } = require('node:util');
const { createReviewState, readReviewState } = require('./execution-review-contract');
const ResultReferenceResolver = require('./result-reference-resolver');
const review = 'needs_review';
const text = value => typeof value === 'string' && value.length > 0 && value.length <= 200 && value.trim() === value;

function check(ok) {
  if (!ok) throw Object.assign(new TypeError('Invalid project review'), { code: 'PROJECT_REVIEW_INVALID' });
}

function freeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) freeze(child);
  }
  return value;
}

function validate(snapshot, terminal) {
  const { executionId, tenantId, userId, goalId, goal, agentState, steps, currentStep, plan } = snapshot;
  const status = terminal ? review : 'running';
  const lifecycle = terminal ? review : 'executing';
  check([executionId, tenantId, userId, goalId, snapshot.requestId].every(text));
  check(snapshot.status === status && goal?.status === status && goal.id === goalId &&
    goal.executionId === executionId && goal.tenantId === tenantId && goal.userId === userId &&
    snapshot.agentLifecycle === lifecycle && agentState?.lifecycle === lifecycle &&
    agentState.executionId === executionId && agentState.goalId === goalId &&
    snapshot.cancellationRequested === false &&
    !snapshot.metadata?.projectOutcome && Array.isArray(snapshot.events));
  check(!snapshot.events.some(event => ['execution.completed', 'execution.failed', 'execution.cancelled',
    'goal.completed', 'goal.failed', 'goal.cancelled'].includes(event?.type)));
  for (const source of [goal, snapshot]) {
    for (const key of ['userId', 'tenantId', 'executionId']) {
      check(!Object.hasOwn(source.metadata || {}, key) || source.metadata[key] === snapshot[key]);
    }
  }
  check(Number.isSafeInteger(currentStep) && currentStep > 0 && currentStep === agentState.currentStep &&
    Array.isArray(steps) && Array.isArray(plan?.steps) && equal(plan, agentState.currentPlan));
  const target = steps.at(-1);
  const { step, planRevision, tool, resolvedInput: input } = target || {};
  check(step === currentStep && target.status === status && tool === 'project.execute_change' &&
    plan.steps[step - 1]?.tool === tool && plan.steps[step - 1].step === step &&
    Number.isSafeInteger(planRevision) && planRevision > 0 &&
    planRevision === (snapshot.metadata?.planRevision ?? 1) &&
    text(target.attemptId) && text(target.projectReservationId) && !target.projectDecision &&
    target.result === null && target.error === null && input && Array.isArray(input.proposals) &&
    input.proposals.length > 0 && input.proposals.length <= 10);
  // Reconstruct the planned input independently, including after result is cleared.
  const priorSteps = steps.slice(0, -1).filter(item =>
    item.planRevision === planRevision && item.status === 'completed' && item.step < step);
  const previous = steps.at(-2);
  let planned;
  try {
    planned = new ResultReferenceResolver().resolve(plan.steps[step - 1].input, {
      previousResult: priorSteps.includes(previous) && previous.step === step - 1 ? previous.result : undefined,
      stepResults: priorSteps
    });
  } catch { check(false); }
  check(equal(planned, input));
  // completeStep retains the preceding tool's output until the next step
  // completes. Accept only the exact proposal consumed by this operation.
  if (snapshot.result !== null) {
    const prior = steps.at(-2);
    check(!terminal && prior?.status === 'completed' && prior.tool === 'project.propose_changes' &&
      prior.planRevision === planRevision && prior.step === step - 1 &&
      plan.steps[step - 2]?.tool === prior.tool && plan.steps[step - 1].input === '$previousResult' &&
      equal(snapshot.result, prior.result) && equal(prior.result, input));
  }
  const key = createHash('sha256').update(JSON.stringify({ tenantId, executionId, planRevision, step, tool, input })).digest('hex');
  check(key === target.operationId);
  for (const prior of steps.slice(0, -1)) {
    check(prior.status !== 'running' && prior.status !== review && prior.operationId !== key &&
      (prior.planRevision < planRevision || (prior.planRevision === planRevision && prior.step < step)));
  }
  if (terminal) {
    check(snapshot.reviewVersion === 2 && typeof snapshot.completedAt === 'string' &&
      Number.isFinite(Date.parse(snapshot.completedAt)) &&
      new Date(snapshot.completedAt).toISOString() === snapshot.completedAt &&
      goal.completedAt === snapshot.completedAt && target.completedAt === snapshot.completedAt);
    readReviewState(target.projectReview);
  } else {
    check(!Object.hasOwn(snapshot, 'reviewVersion') && !Object.hasOwn(target, 'projectReview') &&
      snapshot.completedAt === null && goal.completedAt === null && target.completedAt === null);
  }
  return target;
}

function restoreReview(snapshot) {
  validate(snapshot, true);
  return freeze(structuredClone(snapshot));
}

function finishReview(start, reason) {
  const candidate = structuredClone(start);
  const step = validate(candidate, false);
  step.projectReview = createReviewState({ currentStatus: step.status, reason });
  const completedAt = new Date().toISOString();
  for (const part of [candidate, candidate.goal, step]) Object.assign(part, { status: review, completedAt });
  candidate.result = null;
  candidate.reviewVersion = 2;
  candidate.agentLifecycle = review;
  Object.assign(candidate.agentState, { lifecycle: review, updatedAt: completedAt });
  return restoreReview(candidate);
}

const isUntouched = reservation => reservation?.status === 'running' && !reservation.completedAt;
const isCancelledBeforeEffect = reservation => reservation?.status === 'failed' &&
  reservation.phase === 'terminal' && reservation.revision === 2 &&
  reservation.disposition === 'cancelled_before_effect' && typeof reservation.completedAt === 'string' &&
  Number.isFinite(Date.parse(reservation.completedAt)) &&
  new Date(reservation.completedAt).toISOString() === reservation.completedAt;

function confirm({ execution, checkpoint, reservation }, accepts) {
  const { id, updatedAt, ...payload } = execution;
  check(id === undefined || id === payload.executionId);
  const saved = restoreReview(payload);
  check(equal(saved, checkpoint?.snapshot));
  const step = saved.steps.at(-1);
  check(accepts(reservation) &&
    reservation.id === step.projectReservationId && reservation.key === step.operationId &&
    reservation.executionId === saved.executionId && reservation.tenantId === saved.tenantId &&
    ['step', 'planRevision', 'operationId', 'tool'].every(key => step[key] === reservation[key]));
  if (reservation.owner) check(reservation.owner.attemptId === step.attemptId);
  for (const item of [reservation, reservation.metadata, step, step.metadata]) {
    if (!item) continue;
    for (const key of ['executionId', 'tenantId', 'userId']) {
      check(!Object.hasOwn(item, key) || item[key] === saved[key]);
    }
    for (const key of ['operationId', 'tool', 'step', 'planRevision']) {
      check(!Object.hasOwn(item, key) || item[key] === step[key]);
    }
  }
  return saved;
}

// Historical admission is read-only. It must be followed by confirmation of a
// matching durable resolution; it never establishes a new hold or authority.
const confirmReview = pair => confirm(pair, isUntouched);
const confirmHistoricalReview = pair => confirm(pair, row => isUntouched(row) || isCancelledBeforeEffect(row));

module.exports = { finishReview, restoreReview, confirmReview, confirmHistoricalReview };
