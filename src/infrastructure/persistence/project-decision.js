'use strict';

const { assertStepStartPrincipal } = require('./approval-step-start');
const { assertNoProjectReview, assertExpected, checkStart, requireMatch, validateCheckpoint, uncertain } =
  require('../../core/execution/project-confirmation');

// Run under the same locks as the writes. An approval start may exist only
// in the checkpoint. Neither a stale execution nor an occupied slot may win.
function checkDecision(execution, options, current, checkpoint, reservation, events) {
  const row = options.projectDecision;
  assertStepStartPrincipal(execution, options);
  if (!current || !checkpoint) throw uncertain();
  assertStepStartPrincipal(current, options);
  assertStepStartPrincipal(checkpoint, options);
  assertExpected(reservation, row);
  assertNoProjectReview(current);
  assertNoProjectReview(checkpoint);
  if (options.projectTerminal) {
    const decision = execution.steps.find(s => s.operationId === row.key);
    const validate = snapshot => {
      const prior = snapshot.steps?.find(s => s.operationId === row.key);
      if (!prior) throw uncertain();
      assertExpected(prior, decision);
    };
    validate(current);
    validate(checkpoint);
    validateCheckpoint({ snapshot: current, checkpoint: { snapshot: checkpoint }, events },
      { ...execution, steps: current.steps }, row);
  } else {
    checkStart(checkpoint, execution, row);
    const started = checkpoint.steps.find(s => s.operationId === row.key);
    const candidate = execution.steps.find(s => s.operationId === row.key);
    requireMatch(candidate?.startedAt === started.startedAt && candidate.projectReservationId === row.id &&
      candidate.tool === row.tool && candidate.step === row.step && candidate.planRevision === row.planRevision);
    assertExpected(candidate.resolvedInput, started.resolvedInput);
  }
  const target = execution.steps.find(s => s.operationId === row.key);
  const unresolved = row.status === 'running' && !row.completedAt && target?.status === 'failed' &&
    target.result?.status === 'rollback-failed' && target.result.rollback?.rolledBack === false &&
    target.result.projectOutcome?.kind === 'unknown';
  requireMatch(row.id && (unresolved || (row.status === 'completed' && row.completedAt)) &&
    current.executionId === row.executionId && !current.cancellationRequested &&
    !['cancelled', 'failed', 'completed'].includes(current.status));
  const prior = current.steps?.find(s => s.step === row.step && s.planRevision === row.planRevision);
  if (prior && !options.projectTerminal) checkStart(current, execution, row);
}

function checkLocalDecision(adapter, execution, options) {
  const row = options.projectDecision;
  checkDecision(execution, options, adapter.executions.findById(execution.executionId, options),
    adapter.checkpoints.findLatest(execution.executionId, options)?.snapshot,
    adapter.idempotency.findByKey(row.key, options),
    options.projectTerminal ? adapter.events.findByExecutionId(row.executionId, options) : undefined);
}

module.exports = { assertExpected, checkDecision, checkLocalDecision, validateCheckpoint, requireMatch };
