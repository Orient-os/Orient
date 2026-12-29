'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { once } = require('node:events');
const { scenario, options } = require('../helpers/project-confirmation');
const { open } = require('../helpers/today-runtime');
const { testOwnerSession } = require('../helpers/execution-principal');
const AgentService = require('../../src/application/agent/agent.service');
const createRoutes = require('../../src/interfaces/http/routes/agent.routes');
const createServer = require('../../src/interfaces/http/server');

const { randomUUID } = require('node:crypto');
const { createPersistencePrincipal } = require('../../src/core/security/persistence-principal');
const evidence = require('../../src/infrastructure/execution/project-evidence-reader');
const { createProjectResolution } = require('../../src/infrastructure/execution/project-review-resolution');

async function exercise(t, mode) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-review-http-'));
  let app, server;
  t.after(async () => {
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    await app?.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(root, 'project'));
  const id = 'confirm-resolution';
  const first = await open(root, 'sqlite');
  try {
    await scenario(first.db, 'resolution', { answer: null, reason: 'outcome_unknown' });
  } finally { await first.close(); }

  app = await open(root, 'sqlite');
  const calls = [];
  const { ownerAuth, cookie, csrfToken } = await testOwnerSession();
  app.runtime.ownerSessionAuthorizer = value => ownerAuth.isActiveSession(value);
  app.runtime.requestExecutionCoordinator.ownerSessionAuthorizer = app.runtime.ownerSessionAuthorizer;
  let db = app.db.db;
  const provisioned = !mode.startsWith('missing');
  if (provisioned) {
    const sql = fs.readFileSync(path.resolve(__dirname,
      '../../src/infrastructure/persistence/sqlite/migrations/project-review-resolutions-v1.sql'), 'utf8');
    db.transaction(() => db.exec(sql));
  }
  const rows = () => provisioned ? db.query('SELECT * FROM project_review_resolutions') : [];
  const generation = { ready: true, storeId: 'local-test', epoch: randomUUID() };
  async function context(principal) {
    const execution = await app.db.executions.findById(id, options);
    const attempt = execution.steps.at(-1);
    const { planRevision, step, tool, resolvedInput } = attempt;
    return {
      session: { ...principal, authorized: true },
      execution: { ...execution, planRevision },
      attempt: { ...attempt, executionId: id },
      plan: { executionId: id, planRevision, step, tool, input: resolvedInput, workspaceRoot: path.join(root, 'project') }
    };
  }
  if (mode !== 'unresolved') {
    // Seed only the disposable fixture before taking the baseline. No writer import.
    const binding = await context(options.persistencePrincipal);
    const scope = evidence.bindProjectScope(binding);
    assert.ok(scope);
    const row = await app.db.idempotency.findByKey(scope.operationId, options);
    Object.assign(row, scope, { revision: 2, phase: 'dispatched', completedAt: null, result: null, error: null,
      owner: { attemptId: binding.attempt.attemptId, executorId: 'fixture', authority: 1, mode: 'execution' } });
    db.run('UPDATE idempotency SET payload=? WHERE key=?', [JSON.stringify(row), scope.operationId]);
    // Windows cannot inspect Linux after-images. Only the evidence report is simulated.
    t.mock.method(evidence, 'inspectForResolution', async () => ({
      kind: 'evidence_report', relation: 'matched', workspace: 'after',
      receipt: { state: 'present', version: 1, legacy: false, record: 'verified', count: 1 },
      intent: { state: 'present', version: 3, legacy: false, record: 'pending', count: 1 }
    }));
  }
  // Construct the real check separately for every authenticated request.
  function check(principal, review) {
    return createProjectResolution({ db, principal, directory: root, review,
      isActive: review ? sessionId => ownerAuth.isActiveSession(sessionId) : undefined,
      storeId: generation.storeId, epoch: generation.epoch, readGeneration: () => ({ ...generation }),
      readContext: () => context(principal) });
  }
  const factory = ({ id: executionId, principal, review }) => {
    assert.equal(executionId, id);
    const bound = check(principal, review);
    const resolve = async () => {
      calls.push({ executionId, scope: { persistencePrincipal: principal, tenantId: principal.tenantId } });
      if (mode === 'unresolved') return { kind: 'unresolved', retryable: false };
      return bound();
    };
    resolve.read = bound.read;
    return resolve;
  };
  app.runtime.projectReviewFactory = factory;
  const routes = createRoutes(new AgentService(app.runtime));
  const user = createPersistencePrincipal({ userId: 'ordinary', role: 'user', tenantId: 'local', sessionId: 'user' });
  const denied = { writeHead(status) { this.status = status; }, end() {} };
  await routes.review.resolve({}, denied, id, user);
  assert.equal(denied.status, 403);
  assert.equal(calls.length, 0);
  server = createServer({ memoryRoutes: {}, agentRoutes: routes, ownerAuth });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const url = origin + '/owner/executions/' + id + '/review';
  const headers = { cookie, origin, 'x-orient-csrf': csrfToken, 'content-type': 'application/json' };
  const post = (body, h = headers) => fetch(url + '/resolve', { method: 'POST', headers: h, body: JSON.stringify(body) });
  const state = async () => {
    const execution = await app.db.executions.findById(id, options);
    return structuredClone({
      execution, resolutions: rows(),
      reservation: await app.db.idempotency.findByKey(execution.steps.at(-1).operationId, options),
      checkpoint: await app.db.checkpoints.findLatest(id, options),
      events: await app.db.events.findByExecutionId(id, options)
    });
  };
  const before = await state();
  assert.equal(before.execution.status, 'needs_review');
  assert.equal(before.reservation.status, 'running');
  assert.equal((await fetch(url, { headers })).status, 200);
  assert.equal((await post({}, { cookie, origin })).status, 403);
  for (const input of [{ tenantId: 'other' }, { attemptId: 'other' }, { kind: 'verified' }]) {
    assert.equal((await post(input)).status, 400);
  }
  assert.equal(calls.length, 0);
  assert.deepEqual(await state(), before);
  assert.equal(before.resolutions.length, 0);
  if (mode === 'readback') {
    const outcome = await check(options.persistencePrincipal)();
    assert.equal(outcome.kind, 'verified');
    await new Promise(resolve => server.close(resolve));
    await app.close();
    app = await open(root, 'sqlite');
    db = app.db.db;
    app.runtime.projectReviewFactory = factory;
    const reopened = createRoutes(new AgentService(app.runtime));
    server = createServer({ memoryRoutes: {}, agentRoutes: reopened, ownerAuth });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const get = () => fetch('http://127.0.0.1:' + server.address().port + '/api/v1/tasks/' + id, { headers });
    const detail = await get();
    assert.equal(detail.status, 200);
    assert.deepEqual((await detail.json()).task, {
      id, status: 'needs_review', review: { reason: 'outcome_unknown', retryable: false }, resolution: outcome
    });
    assert.equal(calls.length, 0);
    assert.equal(evidence.inspectForResolution.mock.callCount(), 1);
    assert.deepEqual(await state(), { ...before, resolutions: structuredClone(rows()) });
    db.run('UPDATE project_review_resolutions SET proof=?', ['0'.repeat(64)]);
    const corrupted = await state();
    const rejected = await get();
    assert.equal(rejected.status, 503);
    const error = await rejected.json();
    assert.equal(error.code, 'PROJECT_EXECUTION_STATUS_UNCONFIRMED');
    assert.equal(error.retryable, false);
    assert.deepEqual(Object.keys(error).sort(), ['code', 'message', 'ok', 'retryable']);
    assert.equal(error.ok, false);
    assert.deepEqual(await state(), corrupted);
    assert.equal(evidence.inspectForResolution.mock.callCount(), 1);
    return;
  }
  if (mode === 'verified' || mode === 'control') {
    const results = await Promise.all([1, 2].map(async () => {
      if (mode === 'control') return check(options.persistencePrincipal)();
      const reply = await post({});
      return { status: reply.status, body: await reply.json() };
    }));
    assert.deepEqual(results[0], results[1]);
    if (mode === 'verified') assert.equal(results[0].status, 200, results[0].body.code);
    const outcome = mode === 'control' ? results[0] : results[0].body.resolution;
    assert.equal(outcome.kind, 'verified');
    assert.equal(outcome.retryable, false);
    assert.equal(new Date(outcome.checkedAt).toISOString(), outcome.checkedAt);
    assert.equal(rows().length, 1);
    assert.equal(rows()[0].checked_at, outcome.checkedAt);
    assert.equal(rows()[0].kind, 'verified');
    assert.deepEqual(await state(), { ...before, resolutions: structuredClone(rows()) });
    assert.equal(calls.length, mode === 'control' ? 0 : 2);
    return;
  }
  if (mode === 'missing-control') {
    const result = await check(options.persistencePrincipal)();
    assert.deepEqual(result, { kind: 'store_not_provisioned', retryable: false });
    assert.deepEqual(await state(), before);
    assert.equal(db.query("SELECT 1 FROM sqlite_master WHERE name='project_review_resolutions'").length, 0);
    return;
  }
  const response = await post({});
  const body = await response.json();
  assert.deepEqual(await state(), before);
  if (mode === 'missing') {
    assert.equal(response.status, 503);
    assert.equal(body.code, 'PROJECT_REVIEW_STORE_NOT_PROVISIONED');
    assert.equal(body.retryable, false);
    assert.equal(db.query("SELECT 1 FROM sqlite_master WHERE name='project_review_resolutions'").length, 0);
    assert.equal(calls.length, 1, 'missing table must be distinguished from an unbound route');
    return;
  }
  assert.equal(response.status, 200, body.code);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].executionId, id);
  const { tenantId, persistencePrincipal } = calls[0].scope;
  assert.equal(tenantId, options.tenantId);
  assert.equal(persistencePrincipal.tenantId, tenantId);
  assert.equal(persistencePrincipal.role, 'owner');
  assert.equal(persistencePrincipal.userId, before.execution.userId);
  assert.deepEqual(body, {
    ok: true, task: { id, status: 'needs_review', review: { reason: 'outcome_unknown', retryable: false } },
    resolution: { kind: 'unresolved', retryable: false }
  });
}

test('SQLite direct control records one verified result for two concurrent checks', t => exercise(t, 'control'));
test('SQLite owner HTTP unresolved after reopen preserves the original attempt', t => exercise(t, 'unresolved'));
test('SQLite owner HTTP concurrent verified requests return one durable result', t => exercise(t, 'verified'));
test('SQLite owner HTTP missing resolution table refuses without provisioning', t => exercise(t, 'missing'));
test('SQLite direct control refuses missing table without provisioning', t => exercise(t, 'missing-control'));
test('SQLite owner task reads verified time after reopen without replay or evidence inspection', t => exercise(t, 'readback'));
