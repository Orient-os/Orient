'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const AgentLoop = require('../../src/core/execution/agent-loop');
const ExecutionContext = require('../../src/core/execution/execution-context');
const { createPersistencePrincipal } = require('../../src/core/security/persistence-principal');
const Coordinator = require('../../src/core/runtime/execution-persistence-coordinator');

const tool = 'project.execute_change';
const tenantId = 'local';
const principal = createPersistencePrincipal({ tenantId, userId: 'owner', role: 'owner', sessionId: 'fixture' });
const options = { tenantId, persistencePrincipal: principal };
const defaultPlan = { intent: tool, confidence: 1, steps: [{ step: 1, tool, input: { proposals: [{ action: 'create', path: 'test.txt', content: 'sample' }] } }] };

async function scenario(adapter, mode, recovery) {
  const plan = recovery?.plan ?? defaultPlan;
  const db = adapter.idempotency;
  const id = 'confirm-' + mode;
  const context = new ExecutionContext({ requestId: id, input: 'test', executionId: id, tenantId, userId: 'owner' });
  context.start();
  context.setPlan(plan);
  context.transitionAgentTo('planning');
  context.transitionAgentTo('validating');
  context.transitionAgentTo('executing');
  const published = [];
  const coordinator = new Coordinator({
    ...(recovery && !recovery.withoutReviewStore
      ? { projectReviewStore: require('../../src/infrastructure/persistence/project-review-v2') } : {}),
    persistence: adapter, tenantId,
    progressHub: { publish: packet => published.push(...packet.events) } });
  await coordinator.persistExecution(context, 'insert', principal);
  const calls = { dispatch: 0, fail: 0, complete: 0 };
  let key, attemptedSave = false;
  const registry = {
    has: name => name === tool,
    get: () => ({ name: tool, retryable: false }),
    execute: async (name, input, c) => {
      calls.dispatch++;
      key = c.operationId;
      if (mode === 'missing' || mode === 'fail_missing') assert.equal(await db.delete(key, options), true);
      if (mode === 'replaced') {
        const old = await db.findByKey(key, options);
        await db.delete(key, options);
        await db.begin({ ...old, ...options });
      }
      if (mode === 'winner_failed') await db.fail(key, new Error('another writer'), options);
      if (mode === 'winner_completed') await db.complete(key, { status: 'other' }, options);
      if (mode === 'unknown') return { status: 'unknown' };
      if (mode === 'fail_missing' || mode === 'tool_error') throw Error('tool failure');
      return { status: 'verified', verification: { status: 'passed', failed: 0 },
        projectOutcome: { kind: 'verified', receiptRef: crypto.createHash('sha256').update(tenantId + '\0' + key).digest('hex') } };
    }
  };
  const repo = {
    findByKey: (...args) => db.findByKey(...args),
    begin: args => db.begin(args),
    delete: (...args) => db.delete(...args),
    complete: (...args) => {
      calls.complete++;
      if (mode === 'reject' || recovery) throw Error('write error');
      const result = db.complete(...args);
      if (mode === 'lost') {
        const lost = () => { throw Error('lost reply'); };
        return result?.then ? result.then(lost) : lost();
      }
      if (mode === 'wrong_id') return Promise.resolve(result).then(row => ({ ...row, id: crypto.randomUUID() }));
      return result;
    },
    fail: (...args) => { calls.fail++; return db.fail(...args); }
  };
  const loop = new AgentLoop({ toolRegistry: registry, idempotencyRepository: repo });
  const runtimeContext = { ...options, planRevision: 1, onCheckpoint: async ({ reason, candidate }) => {
    if (reason === 'step_started') {
      key = context.steps[0].operationId;
      if (mode === 'empty_start') return null;
      if (mode === 'start') throw Error('lost start');
    } else {
      if (mode === 'before_publish') await db.delete(key, options);
      if (mode === 'aggregate_failure') {
        const original = adapter.checkpoints.save;
        adapter.checkpoints.save = () => { attemptedSave = true; throw Error('save failed'); };
        try { return await coordinator.checkpoint(candidate || context, 'update', reason, principal); }
        finally { adapter.checkpoints.save = original; }
      }
      if (mode === 'sync_failure') {
        const fs = require('node:fs');
        const original = fs.fsyncSync;
        fs.fsyncSync = fd => {
          if (fs.fstatSync(fd).isDirectory() && fs.existsSync(adapter.aggregateJournalPath) &&
              JSON.parse(fs.readFileSync(adapter.aggregateJournalPath, 'utf8')).state === 'committed') {
            attemptedSave = true;
            throw Object.assign(Error('sync failed'), { code: 'EINVAL' });
          }
          return original(fd);
        };
        try { return await coordinator.checkpoint(candidate, 'update', reason, principal); }
        finally { fs.fsyncSync = original; }
      }
      if (mode === 'stale_checkpoint') {
        const prior = (await adapter.checkpoints.findLatest(id, options)).snapshot;
        prior.steps[0].startedAt = '2000-01-01T00:00:00.000Z';
        await adapter.checkpoints.save(prior, options);
      }
      if (mode === 'lost_aggregate') {
        await coordinator.checkpoint(candidate, 'update', reason, principal);
        throw Error('lost aggregate reply');
      }
      if (mode === 'late') throw Error('checkpoint error');
      if (mode === 'empty') return null;
    }
    return coordinator.checkpoint(candidate || context, 'update', reason, principal);
  } };
  let response, error;
  try { response = await loop.run({ plan, context, runtimeContext }); }
  catch (e) { error = e; }
  const row = await db.findByKey(key, options);
  const snapshot = await adapter.executions.findById(id, options);
  const events = context.events.map(e => e.type);
  assert.equal(calls.dispatch, ['start', 'empty_start'].includes(mode) ? 0 : 1);
  if (mode === 'aggregate_failure' || mode === 'sync_failure') assert.equal(attemptedSave, true);
  if (mode === 'replaced') assert.equal(row.status, 'running');
  if (mode === 'ok' || mode === 'terminal') {
    assert.ifError(error);
    assert.equal(response.status, 'done');
    assert.equal(row.status, 'completed');
    assert.equal(snapshot.steps[0].status, 'completed');
    assert.equal(events.filter(e => e === 'idempotency.completed').length, 1);
    if (mode === 'terminal') {
      const { completeProjectRequest } = require('../../src/core/execution/project-confirmation');
      context.transitionAgentTo('observing');
      context.transitionAgentTo('evaluating');
      const terminal = await completeProjectRequest(context, coordinator, principal);
      assert.equal(terminal.status, 'completed');
      assert.equal((await adapter.checkpoints.findLatest(id, options)).snapshot.status, 'completed');
    }
    return;
  }
  assert.equal(response, undefined);
  assert.ok(error?.recoveryRequired, String(error));
  assert.equal(error.retryable, false);
  assert.equal(error.code, mode.startsWith('winner_') || ['wrong_id', 'replaced', 'stale_checkpoint'].includes(mode)
    ? 'IDEMPOTENCY_TERMINAL_CONFLICT' : 'STATUS_UNCONFIRMED');
  assert.equal(calls.fail, 0, 'unproven effect must never be marked failed');
  assert.ok(!published.some(e => e.type === 'execution.step.completed'));
  assert.equal(context.steps.some(step => step.status === 'completed'), false);
  assert.equal(snapshot.steps.some(step => step.status === 'completed'), ['sync_failure', 'lost_aggregate'].includes(mode));
  assert.equal(context.metadata.projectOutcome, undefined);
  assert.equal(context.observations.some(o => o.success), false);
  for (const event of ['execution.step.completed', 'idempotency.completed', 'idempotency.failed']) {
    assert.equal(events.includes(event), false, event);
  }
  if (mode === 'late' || mode === 'lost') {
    const saved = await adapter.checkpoints.findLatest(id, options);
    const restored = ExecutionContext.restore(saved.snapshot);
    const resumed = await loop.run({ plan, context: restored, runtimeContext: {
      ...options, planRevision: 1, onCheckpoint: ({ candidate, reason }) =>
        coordinator.checkpoint(candidate, 'update', reason, principal)
    } });
    assert.equal(resumed.status, 'done');
    assert.equal(restored.steps.length, 1);
    assert.equal(calls.dispatch, 1);
    assert.equal(calls.complete, 1);
    const durable = await adapter.events.findByExecutionId(id, options);
    assert.equal(durable.filter(e => e.type === 'execution.step.completed').length, 1);
  }
  if (['start', 'reject', 'tool_error', 'unknown'].includes(mode)) assert.equal(row.status, 'running');
  // Component recovery only. This exercises AgentLoop, not the adapter's
  // approval resume / lease capability.
  if (recovery) {
    const saved = await adapter.checkpoints.findLatest(id, options);
    const { answer, reason } = recovery;
    const restored = ExecutionContext.restore(structuredClone(saved.snapshot));
    let reconciled = 0;
    const reconcileOperation = async () => {
      reconciled++;
      if (answer instanceof Error) throw answer;
      return answer;
    };
    const checkpoints = [];
    const runtime = { ...options, planRevision: 1, reconcileOperation,
      onCheckpoint: async ({ reason: label, candidate }) => {
        checkpoints.push(label);
        if (mode === 'review_race') await db.complete(key, { status: 'other' }, options);
        return coordinator.checkpoint(candidate || restored, 'update', label, principal);
      } };
    if (recovery.withoutReviewStore || recovery.forceV2) {
      const before = await adapter.events.findByExecutionId(id, options);
      assert.equal(row.status, 'running');
      assert.equal(snapshot.status, 'running');
      assert.equal(saved.snapshot.status, 'running');
      if (recovery.withoutReviewStore) assert.equal(coordinator.projectReviewStore, null);
      await assert.rejects(loop.run({ plan, context: restored, runtimeContext: runtime }), error => {
        assert.equal(error.statusCode, 503);
        assert.equal(error.code, 'STATUS_UNCONFIRMED');
        assert.equal(error.confirmation, 'STATUS_UNCONFIRMED');
        assert.equal(error.retryable, false);
        assert.equal(error.recoveryRequired, true);
        if (recovery.forceV2) assert.equal(error.cause?.code, 'PROJECT_REVIEW_UNCONFIRMED');
        return true;
      });
      assert.equal(reconciled, 1);
      assert.deepEqual(checkpoints, ['project_review']);
      assert.deepEqual(calls, { dispatch: 1, fail: 0, complete: 1 });
      assert.deepEqual(await adapter.executions.findById(id, options), snapshot);
      assert.deepEqual(await adapter.checkpoints.findLatest(id, options), saved);
      assert.deepEqual(await adapter.events.findByExecutionId(id, options), before);
      const current = await db.findByKey(key, options);
      assert.equal(restored.steps[0].projectReview, undefined);
      assert.equal(restored.events.some(event => event.type === 'execution.step.failed'), false);
      if (mode === 'review_race') {
        assert.equal(current.status, 'completed');
        assert.deepEqual(current.result, { status: 'other' });
      } else assert.deepEqual(current, row);
      return;
    }
    await assert.rejects(loop.run({ plan, context: restored, runtimeContext: runtime }),
      { confirmation: mode === 'review_race' ? 'STATUS_UNCONFIRMED' : 'REVIEW_CONFIRMED', retryable: false });
    assert.equal(restored.events.some(event => event.type === 'execution.step.failed'), false);
    if (mode === 'review_race') {
      assert.equal((await db.findByKey(key, options)).status, 'completed');
      assert.deepEqual(await adapter.checkpoints.findLatest(id, options), saved);
      assert.equal(restored.steps[0].projectReview, undefined);
      return;
    }
    assert.deepEqual(await db.findByKey(key, options), row);
    const after = await adapter.checkpoints.findLatest(id, options);
    const execution = await adapter.executions.findById(id, options);
    assert.equal(execution.status, 'needs_review');
    assert.equal(execution.steps[0].projectReview.reason, reason);
    assert.deepEqual(after.snapshot.steps, execution.steps);
    for (let attempt = 0; attempt < 3; attempt++) {
      assert.throws(() => ExecutionContext.restore(after.snapshot), { code: 'EXECUTION_RESTORE_STATUS_UNSUPPORTED' });
      const context = require('../../src/core/execution/project-review-v2').restoreReview(after.snapshot);
      await assert.rejects(loop.run({ plan, context, runtimeContext: {
        ...options, planRevision: 1, reconcileOperation: () => assert.fail('review must block recovery'),
        onCheckpoint: () => assert.fail('unexpected checkpoint')
      } }), { confirmation: 'REVIEW_REQUIRED', retryable: false });
    }
    assert.deepEqual(await adapter.checkpoints.findLatest(id, options), after);
    assert.deepEqual(calls, { dispatch: 1, fail: 0, complete: 1 });
  }
  if (['late', 'lost', 'empty', 'wrong_id'].includes(mode)) assert.equal(row.status, 'completed');
  if (mode === 'winner_failed') assert.equal(row.status, 'failed');
  if (mode === 'winner_completed') assert.deepEqual(row.result, { status: 'other' });
}
async function cases(t, adapter, { withoutReviewStore = false } = {}) {
  for (const [label, answer, reason] of [
    ['review_race', null, null],
    ['absent', null, 'outcome_unknown'],
    ['pending', { status: 'conflict', reason: 'operation_outcome_unknown' }, 'outcome_unknown'],
    ['mismatch', { status: 'conflict', reason: 'operation_receipt_identity_conflict' }, 'reconciliation_conflict'],
    ['unavailable', new Error('evidence unavailable'), 'outcome_unknown']
  ]) await t.test(withoutReviewStore ? label + ' without V2 returns 503' : label,
    () => scenario(adapter, label, { answer, reason, withoutReviewStore }));
  if (withoutReviewStore) {
    // Match JSONB key order for this probe only. A mismatched operationId would
    // fail validation before reaching the unsupported adapter branch.
    const plan = structuredClone(defaultPlan);
    plan.steps[0].input.proposals = [{ path: 'test.txt', action: 'create', content: 'sample' }];
    await t.test('explicit V2 injection rejects an unsupported adapter', () =>
      scenario(adapter, 'forced_v2', { answer: null, forceV2: true, plan }));
  }
  if (adapter.aggregateJournalPath) await t.test('sync_failure', () => scenario(adapter, 'sync_failure'));
  for (const mode of ['ok', 'missing', 'fail_missing', 'reject', 'lost', 'late', 'winner_failed',
    'winner_completed', 'wrong_id', 'empty', 'start', 'aggregate_failure', 'replaced', 'empty_start', 'before_publish',
    'unknown', 'tool_error', 'lost_aggregate', 'terminal', 'stale_checkpoint']) await t.test(mode, () => scenario(adapter, mode));
}
module.exports = { cases, options, scenario };
