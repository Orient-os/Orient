'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const { open, effects, tool } = require('../helpers/today-runtime');

function project(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-today-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'project', 'test'), { recursive: true });
  fs.writeFileSync(path.join(root, 'project', 'package.json'), '{"name":"today"}\n');
  return root;
}

async function usingRuntime(root, mode, exercise) {
  const app = await open(root, mode);
  try { return await exercise(app); } finally { await app.close(); }
}

// Count physical writes as well as comparing state, so rewriting the same
// reservation cannot masquerade as a read-only replay.
function watchWrites(t, db, mode) {
  const target = mode === 'json' ? db.idempotency : db.db;
  const method = mode === 'json' ? 'write' : 'run';
  const spy = t.mock.method(target, method);
  return () => spy.mock.calls.filter(({ arguments: args }) => mode === 'json' ||
    /\b(?:insert(?:\s+or\s+ignore)?\s+into|update|delete\s+from)\s+idempotency\b/i.test(args[0])).length;
}

async function read({ db, scope }, { executionId, operationId, approvalId }) {
  const row = await db.idempotency.findByKey(operationId, scope);
  const approval = await db.approvals.findById(approvalId, scope);
  const checkpoint = await db.checkpoints.findLatest(executionId, scope);
  const execution = await db.executions.findById(executionId, scope);
  const events = await db.events.findByExecutionId(executionId, scope);
  const mutations = snapshot => snapshot.steps.filter(step => step.tool === tool);
  const decisions = events.filter(e => e.data.tool === tool &&
    ['idempotency.completed', 'idempotency.reused', 'idempotency.reconciled'].includes(e.type));
  const successes = events.filter(e => e.type === 'execution.step.completed' && e.data.tool === tool);
  return { row, approval, checkpoint, execution, events, decisions, successes,
    saved: mutations(checkpoint.snapshot), steps: mutations(execution) };
}

async function approved(app, t) {
  const request = await app.approve();
  const state = await read(app, request);
  assert.ok(state.events.some(e => e.type === 'plan.validation.completed' && e.data.valid));
  assert.ok(state.events.some(e => e.type === 'plan.execution_gate.approved' && e.data.decision === 'allow'));
  assert.ok(state.events.some(e => e.type === 'approval.challenge.persisted' &&
    e.data.approvalId === request.approvalId && e.data.operationId === request.operationId));
  assert.equal(state.row, null);
  assert.equal(state.approval.decision.status, 'approved');
  t.diagnostic('Plan verified and owner decision persisted. No mutation or mutation reservation yet.');
  return request;
}

function verifySuccess(state, request, result) {
  assert.equal(state.execution.status, 'completed');
  assert.equal(state.checkpoint.snapshot.status, 'completed');
  assert.equal(state.approval.used, true);
  assert.equal(state.row.status, 'completed');
  assert.equal(state.row.executionId, request.executionId);
  assert.equal(state.row.operationId, request.operationId);
  assert.equal(state.row.tool, tool);
  assert.deepEqual(state.row.result, result);
  assert.equal(result.projectOutcome.kind, 'verified');
  assert.equal(state.steps.length, 1);
  assert.deepEqual(state.saved, state.steps);
  const [step] = state.steps;
  assert.equal(step.status, 'completed');
  assert.deepEqual(step.result, result);
  assert.equal(step.projectDecision.reservationId, state.row.id);
  assert.equal(state.decisions.length, 1);
  assert.equal(state.decisions[0].id, step.projectDecision.eventId);
  assert.equal(state.successes.length, 1);
  const created = state.events.filter(e => e.type === 'idempotency.checked' &&
    e.data.operationId === request.operationId && e.data.created);
  assert.equal(created.length, 1);
  assert.ok(state.events.some(e => e.type === 'authorization.completed' &&
    e.data.tool === tool && e.data.authorized && e.data.requiresApproval));
}

for (const mode of ['json', 'sqlite']) {
  test(mode + ' / one approved project effect and a read-only replay after reopening', async t => {
    const root = project(t);
    const { request, result, before } = await usingRuntime(root, mode, async app => {
      const request = await approved(app, t);
      const writes = watchWrites(t, app.db, mode);
      const reply = await app.resume(request);
      assert.equal(reply.status, 200);
      assert.equal(reply.resumed, true);
      assert.deepEqual(effects(root), [request.operationId]);
      assert.equal(writes(), 2, 'one reservation creation and one completion');
      const before = await read(app, request);
      verifySuccess(before, request, reply.result);
      return { request, result: reply.result, before };
    });
    await usingRuntime(root, mode, async app => {
      const writes = watchWrites(t, app.db, mode);
      const replay = await app.resume(request);
      const after = await read(app, request);
      assert.equal(replay.status, 200);
      assert.equal(replay.resumed, false);
      assert.equal(replay.reason, 'execution_already_terminal');
      assert.deepEqual(replay.execution.steps.find(s => s.tool === tool).result, result);
      verifySuccess(after, request, result);
      assert.deepEqual(after, before);
      assert.equal(writes(), 0);
      assert.deepEqual(effects(root), [request.operationId]);
    });
  });

  test(mode + ' / confirmed rollback stays a failure via owner HTTP', async t => {
    const root = project(t);
    fs.writeFileSync(path.join(root, 'rollback-probe'), 'yes');
    await usingRuntime(root, mode, async app => {
      const request = await approved(app, t);
      const reply = await app.resume(request);
      assert.equal(reply.status, 409);
      assert.equal(reply.code, 'PROJECT_EXECUTION_ROLLED_BACK');
      assert.equal(reply.task.status, 'failed');
      assert.equal(reply.task.projectOutcome.kind, 'rolled_back');
      assert.equal((await read(app, request)).execution.status, 'failed');
      assert.deepEqual(effects(root), [request.operationId]);
    });
  });

  test(mode + ' / process loss after the effect must not report success or redispatch', async t => {
    const root = project(t);
    const request = await usingRuntime(root, mode, app => approved(app, t));
    const worker = spawnSync(process.execPath, [require.resolve('../helpers/today-runtime'),
      'cut', root, mode, JSON.stringify(request)], { encoding: 'utf8', timeout: 30000, killSignal: 'SIGKILL' });
    assert.ifError(worker.error);
    assert.ok(fs.existsSync(path.join(root, 'cut')), worker.stderr || 'missing cut marker');
    assert.equal(fs.readFileSync(path.join(root, 'cut'), 'utf8'), request.operationId);
    if (process.platform === 'win32') assert.notEqual(worker.status, 0);
    else assert.equal(worker.signal, 'SIGKILL');
    assert.deepEqual(effects(root), [request.operationId]);
    const initial = await usingRuntime(root, mode, app => read(app, request));
    assert.equal(initial.row.status, 'running');
    assert.equal(initial.approval.used, true);
    assert.equal(initial.saved.length, 1);
    assert.equal(initial.saved[0].status, 'running');
    assert.equal(initial.saved[0].projectReservationId, initial.row.id);
    assert.equal(initial.successes.length, 0);
    const expiry = initial.checkpoint.resumeLease?.expiresAtMs;
    assert.ok(Number.isSafeInteger(expiry), 'the interrupted worker left a durable lease');
    if (expiry > Date.now()) await delay(expiry - Date.now() + 30);
    const replies = [];
    let confirmed;
    for (let attempt = 0; attempt < 3; attempt++) {
      await usingRuntime(root, mode, async app => {
        const writes = watchWrites(t, app.db, mode);
        const reply = await app.resume(request);
        t.diagnostic(JSON.stringify({ status: reply.status, code: reply.code, task: reply.task }));
        assert.equal(reply.task?.status, 'needs_review');
        assert.equal(reply.task.review.reason, 'outcome_unknown');
        assert.ok(reply.message);
        const state = await read(app, request);
        const { status, code, retryable } = reply;
        replies.push({ status, code, retryable });
        t.diagnostic(JSON.stringify({ attempt, status, code, retryable, reservation: state.row.status,
          execution: state.execution.status, effects: effects(root).length, writes: writes() }));
        assert.deepEqual(effects(root), [request.operationId]);
        assert.equal(writes(), 0);
        assert.deepEqual(state.row, initial.row);
        assert.equal(state.successes.length, 0);
        assert.equal(state.decisions.length, 0);
        assert.equal(state.execution.status, 'needs_review');
        assert.equal(state.execution.goal.status, 'needs_review');
        assert.equal(state.execution.agentLifecycle, 'needs_review');
        assert.equal(state.steps[0].status, 'needs_review');
        assert.equal(state.steps[0].projectReview.reason, 'outcome_unknown');
        assert.equal(state.checkpoint.snapshot.status, 'needs_review');
        assert.equal(state.approval.used, true);
        confirmed ??= state;
        assert.deepEqual(state, confirmed);
        assert.ok([...state.saved, ...state.steps].every(s => s.status !== 'completed'));
      });
    }
    const expected = { status: 409, code: 'PROJECT_EXECUTION_OUTCOME_UNKNOWN', retryable: false };
    assert.deepEqual(replies, [expected, expected, expected]);
  });
}

test('cut worker reports a fixed failure without exposing error details', t => {
  for (const request of ['{}', 'invalid-request']) {
    const result = spawnSync(process.execPath, [
      require.resolve('../helpers/today-runtime'), 'cut', project(t), 'invalid-mode', request
    ], { encoding: 'utf8', timeout: 30000, env: { ...process.env, NODE_NO_WARNINGS: '1' } });
    assert.equal(result.status, 2);
    assert.equal(result.stderr.trim(), 'Cut worker failed.');
  }
});
