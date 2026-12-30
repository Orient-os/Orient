'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const ExecutionContext = require('../../../../src/core/execution/execution-context');
const { createPersistencePrincipal } = require('../../../../src/core/security/persistence-principal');
const { createRuntimeResponseV1 } = require('../../../../src/interfaces/http/contracts/runtime-response.v1');

const owner = createPersistencePrincipal({ userId: 'owner', tenantId: 'local', role: 'owner', sessionId: 's' });
const tool = 'project.execute_change';
function start() {
  const context = new ExecutionContext({ executionId: 'ex', requestId: 'req', input: 'private',
    userId: owner.userId, tenantId: owner.tenantId });
  context.start();
  const input = { proposals: [{ action: 'create', path: 'private', content: 'secret' }] };
  context.setPlan({ steps: [{ step: 1, tool, input }, { step: 2, tool: 'dependent', dependsOn: [1] }] });
  for (const phase of ['planning', 'validating', 'executing']) context.transitionAgentTo(phase);
  const identity = { tenantId: 'local', executionId: 'ex', planRevision: 1, step: 1, tool };
  const operationId = createHash('sha256').update(JSON.stringify({ ...identity, input })).digest('hex');
  context.startStep({ step: 1, tool, operationId, resolvedInput: input });
  const snapshot = JSON.parse(JSON.stringify(context.snapshot()));
  const step = snapshot.steps[0];
  step.attemptId = randomUUID();
  step.projectReservationId = randomUUID();
  return snapshot;
}

test('incomplete V2 composition fails at construction', () => {
  const Runtime = require('../../../../src/core/runtime/orient-runtime');
  for (const projectReviewStore of [{ read() {} }, { commit() {} }, {}]) {
    assert.throws(() => new Runtime({ toolRegistry: {}, agentOrchestrator: {}, projectReviewStore }),
      { code: 'PROJECT_REVIEW_STORE_INCOMPLETE' });
  }
});

test('a completed proposal is intermediate input, never a terminal review result', () => {
  const { finishReview } = require('../../../../src/core/execution/project-review-v2');
  const context = new ExecutionContext({ executionId: 'ex', requestId: 'req', input: 'private',
    userId: owner.userId, tenantId: owner.tenantId });
  context.start();
  const propose = { step: 1, tool: 'project.propose_changes' };
  context.setPlan({ steps: [propose, { step: 2, tool, input: '$previousResult', dependsOn: 1 }] });
  for (const phase of ['planning', 'validating', 'executing']) context.transitionAgentTo(phase);
  const input = start().steps[0].resolvedInput;
  context.startStep(propose);
  context.completeStep({ ...propose, result: input });
  const identity = { tenantId: 'local', executionId: 'ex', planRevision: 1, step: 2, tool };
  const operationId = createHash('sha256').update(JSON.stringify({ ...identity, input })).digest('hex');
  context.startStep({ step: 2, tool, operationId, resolvedInput: input });
  Object.assign(context.steps[1], { attemptId: randomUUID(), projectReservationId: randomUUID() });
  const snapshot = JSON.parse(JSON.stringify(context.snapshot()));
  assert.deepEqual(snapshot.result, input);
  const held = finishReview(snapshot, 'outcome_unknown');
  assert.deepEqual(held.steps[0], snapshot.steps[0]);
  assert.equal(held.result, null);
  assert.equal(held.steps[1].status, 'needs_review');
  const changed = structuredClone(held);
  changed.steps[0].result.proposals[0].content = 'other';
  const { restoreReview } = require('../../../../src/core/execution/project-review-v2');
  assert.throws(() => restoreReview(changed), { code: 'PROJECT_REVIEW_INVALID' });
  const mixed = structuredClone(held);
  mixed.metadata.planRevision = 2;
  mixed.steps[1].planRevision = 2;
  mixed.steps[1].operationId = createHash('sha256').update(JSON.stringify({
    ...identity, planRevision: 2, input
  })).digest('hex');
  assert.throws(() => restoreReview(mixed), { code: 'PROJECT_REVIEW_INVALID' });
  mixed.steps[0].planRevision = 2;
  assert.deepEqual(restoreReview(mixed), mixed);
  snapshot.result = { status: 'verified' };
  assert.throws(() => finishReview(snapshot, 'outcome_unknown'));
});

test('JSON normalization cannot erase an unsupported review marker', () => {
  const Repo = require('../../../../src/infrastructure/persistence/json/execution.repository');
  const record = Repo.prototype.normalize({ ...start(), reviewVersion: 3 });
  assert.throws(() => ExecutionContext.restore(record), { code: 'EXECUTION_RESTORE_STATUS_UNSUPPORTED' });
});

test('a spent ID only identifies its own running project reservation', async () => {
  const Coordinator = require('../../../../src/core/runtime/request-execution-coordinator');
  const context = start();
  const [step] = context.steps;
  const identity = { executionId: context.executionId, tool, step: step.step, planRevision: step.planRevision };
  const approval = { ...identity, approvalId: 'used', used: true, decision: { status: 'approved' },
    metadata: { operationId: step.operationId } };
  const row = { ...identity, id: step.projectReservationId, key: step.operationId, status: 'running',
    tenantId: context.tenantId, operationId: step.operationId };
  const runtime = { tenantId: context.tenantId, persistenceCoordinator: { projectReviewStore: {} },
    persistence: { approvals: { findById: () => approval }, idempotency: { findByKey: () => row } } };
  const matches = () => Coordinator.prototype.matchesStartedProject.call(runtime, context, 'used', owner);
  assert.equal(await matches(), true);
  for (const [source, field, bad] of [[approval, 'used', false], [approval, 'approvalId', 'other'],
    [approval, 'executionId', 'other'], [approval.metadata, 'operationId', 'other'], [row, 'id', 'other'],
    [row, 'tenantId', 'other'], [row, 'operationId', 'other'], [row, 'status', 'completed'],
    [step, 'attemptId', null], [runtime.persistenceCoordinator, 'projectReviewStore', null]]) {
    const original = source[field];
    source[field] = bad;
    assert.equal(await matches(), false, field);
    source[field] = original;
  }
});

test('V1 cannot silently restore a partial V2 review as running', () => {
  for (const mutate of [
    s => { s.steps[0].status = 'needs_review'; },
    s => { s.agentLifecycle = 'needs_review'; },
    s => { s.agentState.lifecycle = 'needs_review'; },
    s => { s.reviewVersion = 2; }
  ]) {
    const snapshot = start();
    mutate(snapshot);
    assert.throws(() => ExecutionContext.restore(snapshot), { code: 'EXECUTION_RESTORE_STATUS_UNSUPPORTED' });
  }
  const legacy = start();
  assert.equal(ExecutionContext.restore(legacy).status, 'running');
  assert.throws(() => createRuntimeResponseV1({ taskId: 'ex', status: 'needs_review' }),
    { code: 'RUNTIME_RESPONSE_INVALID' });
});

test('terminal review survives round-trip with aligned states and unchanged history', () => {
  const { finishReview, restoreReview } = require('../../../../src/core/execution/project-review-v2');
  const live = start();
  const before = structuredClone(live);
  const saved = finishReview(live, 'outcome_unknown');
  const restored = restoreReview(JSON.parse(JSON.stringify(saved)));
  assert.deepEqual(live, before);
  assert.deepEqual(restored, saved);
  assert.equal(saved.reviewVersion, 2);
  for (const value of [saved.status, saved.goal.status, saved.agentLifecycle, saved.agentState.lifecycle,
    saved.steps[0].status]) assert.equal(value, 'needs_review');
  assert.equal(saved.steps[0].projectReview.reason, 'outcome_unknown');
  assert.equal(saved.steps[0].projectReview.retryable, false);
  assert.equal(saved.steps.length, 1);
  assert.deepEqual(saved.events, before.events);
  assert.throws(() => { restored.steps[0].status = 'completed'; }, TypeError);
  assert.throws(() => finishReview(restored, 'reconciliation_conflict'));
  assert.throws(() => ExecutionContext.restore(restored));
});

test('closed, inconsistent, cancelled or already completed dependent work cannot enter review', () => {
  const { finishReview } = require('../../../../src/core/execution/project-review-v2');
  for (const mutate of [
    s => { s.status = 'failed'; }, s => { s.cancellationRequested = true; },
    s => { s.goal.userId = 'foreign'; }, s => { s.agentState.goalId = 'foreign'; },
    s => { s.steps[0].status = 'completed'; }, s => { s.steps[0].resolvedInput.proposals[0].content = 'changed'; },
    s => { s.steps.push({ step: 2, planRevision: 1, tool: 'dependent', status: 'completed' }); }
  ]) {
    const live = start();
    mutate(live);
    assert.throws(() => finishReview(live, 'outcome_unknown'));
  }
});

function response() {
  return { writeHead(status, headers) { this.status = status; this.headers = headers; },
    end(raw) { this.body = JSON.parse(raw); } };
}

function aggregate(reason) {
  const { finishReview } = require('../../../../src/core/execution/project-review-v2');
  const execution = structuredClone(finishReview(start(), reason));
  const step = execution.steps[0];
  const reservation = { id: step.projectReservationId, status: 'running', tenantId: 'local',
    executionId: 'ex', step: 1, planRevision: 1, tool, key: step.operationId, operationId: step.operationId };
  return { execution, checkpoint: { snapshot: structuredClone(execution) }, reservation };
}

async function resume(read, principal = owner) {
  const routes = require('../../../../src/interfaces/http/routes/project-review-v2.routes')({ read });
  const res = response();
  await routes.resume({}, res, 'ex', principal);
  return res;
}

for (const [reason, code] of [['outcome_unknown', 'PROJECT_EXECUTION_OUTCOME_UNKNOWN'],
  ['reconciliation_conflict', 'PROJECT_EXECUTION_RECONCILIATION_CONFLICT']]) {
  test('confirmed ' + reason + ' returns the same safe 409 on every reopen', async () => {
    const raw = JSON.stringify(aggregate(reason));
    for (let n = 0; n < 3; n++) {
      const res = await resume(async (id, scope) => {
        assert.equal(id, 'ex');
        assert.equal(scope.persistencePrincipal, owner);
        return JSON.parse(raw);
      });
      assert.equal(res.status, 409);
      assert.equal(res.headers['Cache-Control'], 'no-store');
      assert.equal(res.headers['X-ORIENT-API-Version'], 'v2');
      assert.match(res.body.message, reason === 'outcome_unknown' ? /النتيجة غير مؤكدة/ : /تعارض/);
      assert.deepEqual(res.body, { ok: false, code, message: res.body.message, retryable: false,
        task: { id: 'ex', status: 'needs_review', review: { reason, retryable: false } } });
    }
  });
}

test('no assertion of terminal state on missing, divergent or unconfirmed data', async () => {
  for (const change of [
    pair => { delete pair.checkpoint; }, pair => { delete pair.reservation; },
    pair => { pair.reservation.status = 'completed'; },
    pair => { pair.checkpoint.snapshot.steps[0].projectReview.reason = 'reconciliation_conflict'; },
    pair => { pair.execution.agentState.lifecycle = 'executing'; },
    pair => { pair.execution.steps[0].projectReview.retryable = true; },
    pair => { pair.reservation.id = 'other'; }, pair => { delete pair.execution.reviewVersion; },
    pair => { pair.execution.goal.userId = 'other'; },
    () => { throw Error('private evidence path'); }
  ]) {
    const pair = aggregate('outcome_unknown');
    const res = await resume(async () => { change(pair); return pair; });
    assert.equal(res.status, 503);
    assert.match(res.body.message, /تأكيد حفظ/);
    assert.deepEqual(res.body, { ok: false, code: 'PROJECT_EXECUTION_STATUS_UNCONFIRMED', retryable: false,
      message: res.body.message });
  }
});

test('a foreign or unissued principal cannot see a review', async () => {
  let reads = 0;
  const read = async () => { reads++; return aggregate('outcome_unknown'); };
  for (const principal of [null, { ...owner }, createPersistencePrincipal({ ...owner, role: 'user' })]) {
    assert.equal((await resume(read, principal)).status, 403);
  }
  assert.equal(reads, 0);
  const foreign = await resume(read, createPersistencePrincipal({ ...owner, userId: 'other' }));
  assert.equal(foreign.status, 404);
  assert.equal(foreign.body.task, undefined);
});

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const createPersistence = require('../../../../src/infrastructure/persistence/persistence-factory');
const scope = { tenantId: 'local', persistencePrincipal: owner };

for (const mode of ['json', 'sqlite']) {
  for (const cancellationFirst of [false, true]) {
    test(mode + ' factory V2 restart, cancellation first = ' + cancellationFirst, async t => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'review-v2-'));
      const open = () => createPersistence({ persistenceMode: mode, agentDataDirectory: path.join(root, 'agent') });
      let service;
      t.after(async () => { await service?.close(); fs.rmSync(root, { recursive: true, force: true }); });
      service = open();
      const db = service.adapter;
      const startState = start();
      const step = startState.steps[0];
      const { record } = await db.idempotency.begin({ ...scope, executionId: 'ex', step: 1,
        planRevision: 1, operationId: step.operationId, tool });
      step.projectReservationId = record.id;
      const effects = path.join(root, 'effects');
      fs.appendFileSync(effects, step.operationId);
      const events = startState.events.map(e => ({ ...e, data: { ...e.data, userId: 'owner', tenantId: 'local' } }));
      await db.commitExecutionAggregate({ execution: startState, executionMode: 'insert', events,
        checkpoint: startState, options: scope });
      const history = await db.events.findByExecutionId('ex', scope);
      assert.ok(history.length);
      const store = require('../../../../src/infrastructure/persistence/project-review-v2');
      if (cancellationFirst) {
        await db.executions.update('ex', { cancellationRequested: true }, scope);
        await assert.rejects(store.commit(db, startState, 'outcome_unknown', scope));
        assert.equal((await db.executions.findById('ex', scope)).cancellationRequested, true);
        assert.equal((await db.checkpoints.findLatest('ex', scope)).snapshot.status, 'running');
        return;
      }
      await store.commit(db, startState, 'outcome_unknown', scope);
      await assert.rejects(async () => db.executions.update('ex', { status: 'cancelled' }, scope));
      await assert.rejects(async () => db.checkpoints.save(startState, scope));
      const original = await db.checkpoints.findLatest('ex', scope);
      assert.equal(original.snapshot.status, 'needs_review');
      for (let i = 0; i < 3; i++) {
        await service.close();
        service = open();
        const fresh = service.adapter;
        const writes = t.mock.method(fresh.idempotency, 'begin');
        const read = (id, options) => store.read(fresh, id, options);
        const res = await resume(read);
        assert.equal(res.status, 409);
        assert.equal(res.body.code, 'PROJECT_EXECUTION_OUTCOME_UNKNOWN');
        assert.equal((await resume(async () => { throw Error('disk'); })).status, 503);
        assert.deepEqual(await fresh.checkpoints.findLatest('ex', scope), original);
        assert.deepEqual(await fresh.events.findByExecutionId('ex', scope), history);
        assert.deepEqual(await fresh.idempotency.findByKey(step.operationId, scope), record);
        assert.equal(writes.mock.callCount(), 0);
        assert.equal(fs.readFileSync(effects, 'utf8'), step.operationId);
      }
    });
  }
}

test('confirmed review GET is read only, missing store has a separate response', async () => {
  const pair = aggregate('outcome_unknown');
  const routes = require('../../../../src/interfaces/http/routes/project-review-v2.routes')({
    read: async () => pair,
    resolve: async () => ({ kind: 'store_not_provisioned', retryable: false })
  });
  const res = response();
  await routes.task({}, res, 'ex', owner);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.task.review, { reason: 'outcome_unknown', retryable: false });
  assert.equal(res.body.task.status, 'needs_review');
  const unavailable = response();
  await routes.resolve({}, unavailable, 'ex', owner);
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.body.code, 'PROJECT_REVIEW_STORE_NOT_PROVISIONED');
  assert.equal(unavailable.body.retryable, false);
  assert.equal(unavailable.body.task, undefined);
});

test('owner review HTTP never reports cancellation for a running reservation', async () => {
  const pair = aggregate('outcome_unknown');
  const before = structuredClone(pair);
  const cancellation = { kind: 'cancelled_before_effect', checkedAt: new Date().toISOString(), retryable: false };
  const createRoutes = require('../../../../src/interfaces/http/routes/project-review-v2.routes');
  for (const readResolution of [undefined, async () => cancellation]) {
    const routes = createRoutes({ read: async () => pair, resolve: async () => cancellation, readResolution });
    for (const action of readResolution ? ['task', 'resolve'] : ['resolve']) {
      const res = response();
      await routes[action]({}, res, 'ex', owner);
      assert.equal(res.status, 503);
      assert.equal(res.body.code, 'PROJECT_EXECUTION_STATUS_UNCONFIRMED');
      assert.equal(res.body.retryable, false);
      assert.equal(res.body.task, undefined);
      assert.equal(res.body.resolution, undefined);
    }
  }
  assert.deepEqual(pair, before);
});

test('foreign reservation, unsupported marker, malformed history and partial review never confirm', async () => {
  for (const change of [
    pair => { pair.reservation.userId = 'foreign'; },
    pair => { pair.reservation.metadata = { tenantId: 'other' }; },
    pair => { pair.reservation.owner = { attemptId: 'other' }; },
    pair => { pair.execution.steps[0].projectReview.extra = true; },
    pair => { pair.execution.reviewVersion = 3; },
    pair => { pair.execution.events.push({ type: 'execution.completed' }); }
  ]) {
    const pair = aggregate('outcome_unknown');
    change(pair);
    pair.checkpoint.snapshot = structuredClone(pair.execution);
    assert.equal((await resume(async () => pair)).status, 503);
  }
});

test('review refuses plan input drift even when both stored plans agree', () => {
  const { finishReview, restoreReview } = require('../../../../src/core/execution/project-review-v2');
  const saved = structuredClone(finishReview(start(), 'outcome_unknown'));
  for (const plan of [saved.plan, saved.agentState.currentPlan]) {
    plan.steps[0].input.proposals[0].content = 'different';
  }
  assert.throws(() => restoreReview(saved), { code: 'PROJECT_REVIEW_INVALID' });
});

test('runtime restore excludes stale revisions from both reference forms', async () => {
  const AgentLoop = require('../../../../src/core/execution/agent-loop');
  const loop = new AgentLoop({ toolRegistry: {} });
  const steps = [{ step: 1, tool: 'project.propose_changes' }, { step: 2, tool, input: '$previousResult' }];
  const old = { ...steps[0], status: 'completed', planRevision: 1, result: { proposals: ['stale'] } };
  const current = { ...old, planRevision: 2, result: { proposals: ['current'] } };
  for (const history of [[old], [old, current]]) {
    const context = { steps: history, record() {} };
    const stepResults = [];
    await loop.restoreLoopState({ steps, context, completedSteps: new Set(), stepResults, planRevision: 2 });
    const resolve = input => loop.resolveStepInput({ step: { ...steps[1], input }, stepNumber: 2,
      context, stepResults, lastResult: stepResults.at(-1)?.result ?? null });
    if (history.length === 1) {
      assert.deepEqual(stepResults, []);
      assert.equal(resolve('$previousResult'), null);
      assert.throws(() => resolve('$step.1.result'), { code: 'STEP_RESULT_NOT_AVAILABLE' });
    } else {
      assert.deepEqual(stepResults.map(s => s.planRevision), [2]);
      assert.deepEqual(resolve('$previousResult'), current.result);
      assert.deepEqual(resolve('$step.1.result'), current.result);
    }
  }
});
