'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { createHash, randomUUID } = require('node:crypto');
const createPersistence = require('../../src/infrastructure/persistence/persistence-factory');
const { acquireMaintenanceLock } = require('../../src/infrastructure/backup/maintenance-lock');
const { createReservationWriter } = require('../../src/infrastructure/execution/project-reservation-writer');
const { createProjectResolution, createSQLiteReviewResolution } = require('../../src/infrastructure/execution/project-review-resolution');
const store = require('../../src/infrastructure/persistence/project-review-v2');
const ExecutionContext = require('../../src/core/execution/execution-context');
const { createPersistencePrincipal } = require('../../src/core/security/persistence-principal');
const { permit } = require('../helpers/reservation-writer-cases');
const { testOwnerSession } = require('../helpers/execution-principal');
const createRoutes = require('../../src/interfaces/http/routes/project-review-v2.routes');
const createServer = require('../../src/interfaces/http/server');

async function fixture(t, mode) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-cancel-http-'));
  const workspaceRoot = path.join(root, 'project');
  const directory = path.join(root, 'evidence');
  for (const dir of [workspaceRoot, directory]) fs.mkdirSync(dir, { mode: 0o700 });
  const lock = acquireMaintenanceLock({ repoRoot: root });
  const open = () => createPersistence({ persistenceMode: 'sqlite', agentDataDirectory: path.join(root, 'data', 'agent') });
  let service = open();
  t.after(async () => {
    await service?.close();
    lock.release();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const { ownerAuth, cookie, csrfToken } = await testOwnerSession();
  const sessionId = ownerAuth.authenticate(cookie.split('=')[1]).sessionId;
  const principal = createPersistencePrincipal({ tenantId: 'local', userId: 'owner', role: 'owner', sessionId });
  const options = { tenantId: principal.tenantId, persistencePrincipal: principal };
  const id = mode + '-review';
  const tool = 'project.execute_change';
  const input = { proposals: [{ action: 'create', path: 'note.txt', content: 'synthetic' }] };
  const identity = { tenantId: 'local', executionId: id, planRevision: 1, step: 1, tool };
  const operationId = createHash('sha256').update(JSON.stringify({ ...identity, input })).digest('hex');
  const execution = new ExecutionContext({ userId: 'owner', tenantId: 'local', executionId: id, requestId: id, input: 'synthetic' });
  execution.start();
  execution.setPlan({ steps: [{ step: 1, tool, input }] });
  for (const phase of ['planning', 'validating', 'executing']) execution.transitionAgentTo(phase);
  execution.startStep({ step: 1, tool, operationId, resolvedInput: input });
  const start = JSON.parse(JSON.stringify(execution.snapshot()));
  const attempt = start.steps[0];
  attempt.attemptId = randomUUID();
  const context = saved => ({
    session: { ...principal, authorized: true },
    execution: { ...saved, planRevision: 1 },
    attempt: { ...saved.steps[0], executionId: id },
    plan: { ...identity, workspaceRoot, input }
  });
  const generation = { storeId: 'test-store', epoch: randomUUID(), ready: true, cancelConfirmed: true };
  const a = service.adapter;
  const writer = createReservationWriter({ context: context(start), principal,
    source: { ...generation, kind: 'sqlite', repoRoot: root, maintenanceLock: lock, repo: a.idempotency, db: a.db },
    attemptId: attempt.attemptId, executorId: 'fixture',
    authorize: req => permit(generation, req) });
  const { kind, claim } = await writer.begin();
  assert.equal(kind, 'created');
  attempt.projectReservationId = (await a.idempotency.findByKey(operationId, options)).id;
  await a.commitExecutionAggregate({ execution: start, executionMode: 'insert',
    events: start.events.map(e => ({ ...e, data: { ...e.data, userId: 'owner', tenantId: 'local' } })),
    checkpoint: start, options });
  const review = await store.commit(a, start, 'outcome_unknown', options);
  if (mode === 'cancelled') {
    assert.equal((await writer.cancel(claim)).kind, 'committed');
  } else {
    assert.equal((await writer.dispatch(claim)).kind, 'committed');
    const Store = require('../../src/infrastructure/execution/project-operation-receipt-store');
    const { tenantId, operationId, workspaceId, changeSetHash } = require('../../src/infrastructure/execution/project-evidence-reader').bindProjectScope(context(review));
    const receiptIdentity = { tenantId, operationId, workspaceId, changeSetHash };
    const [change] = input.proposals;
    const receipts = new Store({ directory });
    receipts.beginIntent({ ...receiptIdentity, changes: [{ action: change.action, path: change.path,
      beforeExists: false, beforeMode: null, beforeType: 'absent', beforeContent: null,
      beforeContentSha256: null, afterContentSha256: createHash('sha256').update(change.content).digest('hex') }] });
    fs.writeFileSync(path.join(workspaceRoot, change.path), change.content, { mode: 0o600 });
    receipts.write({ ...receiptIdentity, requireIntentJournal: true, result: { status: 'verified',
      verification: { status: 'passed', failed: 0 }, changeSet: { changes: [change] } } });
  }
  const row = await a.idempotency.findByKey(operationId, options);
  assert.equal(row.status, mode === 'cancelled' ? 'failed' : 'running');
  assert.equal(row.phase, mode === 'cancelled' ? 'terminal' : 'dispatched');
  assert.equal(row.revision, 2);
  if (mode === 'cancelled') assert.equal(row.disposition, 'cancelled_before_effect');
  assert.equal(fs.existsSync(path.join(workspaceRoot, 'note.txt')), mode === 'verified');
  a.db.exec(fs.readFileSync(path.join(__dirname, '../../src/infrastructure/persistence/sqlite/migrations/project-review-resolutions-v1.sql'), 'utf8'));
  const check = createProjectResolution({ db: a.db, principal, directory,
    storeId: generation.storeId, epoch: generation.epoch, readGeneration: () => generation,
    readContext: () => context(review) });
  const saved = await check();
  assert.equal(saved.kind, mode === 'cancelled' ? 'cancelled_before_effect' : 'verified');
  assert.equal(saved.retryable, false);
  assert.equal(new Date(saved.checkedAt).toISOString(), saved.checkedAt);
  const baseline = a.db.query('SELECT * FROM project_review_resolutions');
  assert.equal(baseline.length, 1);
  const dbPath = a.db.filePath;
  await service.close();
  service = null;
  assert.equal(fs.existsSync(dbPath + '-wal'), false);
  assert.equal(fs.existsSync(dbPath + '-shm'), false);
  const database = fs.readFileSync(dbPath);
  return { database, workspaceRoot, directory, ownerAuth, cookie, csrfToken, principal, options, id, operationId,
    generation, row, saved, baseline };

}

async function exercise(t, f, method, { historical, malformed = null, missing = false }) {
  const { database, workspaceRoot, directory, ownerAuth, cookie, csrfToken, principal, options,
    id, operationId, generation, row, saved, baseline } = f;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-cancel-view-'));
  const data = path.join(root, 'agent');
  fs.mkdirSync(data, { mode: 0o700 });
  fs.writeFileSync(path.join(data, 'orient.db'), database, { mode: 0o600 });
  const service = createPersistence({ persistenceMode: 'sqlite', agentDataDirectory: data });
  let server;
  t.after(async () => {
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    await service.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const current = service.adapter;
  // Negative cases corrupt only this isolated synthetic fixture after the real cancellation.
  if (malformed && !missing) current.db.run('UPDATE idempotency SET payload=? WHERE key=?', [JSON.stringify({ ...row, ...malformed }), operationId]);
  if (missing) current.db.run('DELETE FROM project_review_resolutions');
  const beforeResolutions = current.db.query('SELECT * FROM project_review_resolutions');
  const beforeRequest = await current.idempotency.findByKey(operationId, options);
  if (!malformed) assert.deepEqual(beforeRequest, row);
  const beforeHistory = { execution: await current.executions.findById(id, options),
    checkpoint: await current.checkpoints.findLatest(id, options),
    events: await current.events.findByExecutionId(id, options) };
  const bound = (p, review) => createSQLiteReviewResolution({ adapter: current, principal: p, review,
    directory, workspaceRoot, isActive: id => ownerAuth.isActiveSession(id),
    storeId: generation.storeId, epoch: generation.epoch, readGeneration: () => generation });
  let resolveCalls = 0;
  const routes = createRoutes({
    read: (id, options) => store.read(current, id, options),
    resolve: (id, scope, review) => { resolveCalls++; return bound(scope.persistencePrincipal, review)(); },
    readResolution: (id, scope, review) => bound(scope.persistencePrincipal, review).read()
  });
  server = createServer({ memoryRoutes: {}, agentRoutes: { review: routes }, ownerAuth });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const base = origin + '/owner/executions/' + id + '/review';
  const writes = ['run', 'exec', 'transaction'].map(name => t.mock.method(current.db, name));
  const inspect = t.mock.method(require('../../src/infrastructure/execution/project-evidence-reader'), 'inspectForResolution');
  const reply = await fetch(base + (method === 'POST' ? '/resolve' : ''), {
    method, headers: { cookie, origin, 'x-orient-csrf': csrfToken, 'content-type': 'application/json' },
    ...(method === 'POST' ? { body: '{}' } : {})
  });
  const body = await reply.json();
  if (historical) {
    assert.equal(resolveCalls, 0);
    for (const spy of writes) assert.equal(spy.mock.callCount(), 0);
    assert.equal(inspect.mock.callCount(), 0);
  } else {
    assert.equal(resolveCalls, method === 'POST' ? 1 : 0);
  }
  assert.deepEqual(current.db.query('SELECT * FROM project_review_resolutions'), beforeResolutions);
  if (!missing) assert.deepEqual(beforeResolutions, baseline);
  assert.deepEqual(await current.idempotency.findByKey(operationId, options), beforeRequest);
  assert.deepEqual({ execution: await current.executions.findById(id, options),
    checkpoint: await current.checkpoints.findLatest(id, options),
    events: await current.events.findByExecutionId(id, options) }, beforeHistory);
  assert.equal(fs.existsSync(path.join(workspaceRoot, 'note.txt')), !historical);
  if (malformed || missing) {
    assert.equal(reply.status, 503);
    assert.equal(body.code, 'PROJECT_EXECUTION_STATUS_UNCONFIRMED');
    assert.equal(body.retryable, false);
    assert.equal(body.task, undefined);
    assert.equal(body.resolution, undefined);
    return;
  }
  assert.equal(reply.status, 200, body.code);
  assert.deepEqual(method === 'GET' ? body.task.resolution : body.resolution, saved);
  assert.equal(body.task.status, 'needs_review');
  // The Runtime status projection retains the original confirmation contract:
  // cancelled history may be displayed only by the dedicated route.
  const Runtime = require('../../src/core/runtime/orient-runtime');
  const getStatus = () => Runtime.prototype.getExecutionStatus.call({
    tenantId: 'local', persistence: current, projectReviewStore: store
  }, id, { persistencePrincipal: principal });
  if (historical) {
    await assert.rejects(getStatus, { code: 'STATUS_UNCONFIRMED' });
  } else {
    assert.equal((await getStatus()).status, 'needs_review');
  }
}


test('SQLite HTTP historical review, isolated read-only snapshots', { skip: process.platform !== 'linux' }, async t => {
  const cancelled = await fixture(t, 'cancelled');
  const running = await fixture(t, 'verified');
  for (const method of ['GET', 'POST']) {
    const operation = method === 'GET' ? 'GET displays historical cancellation in task' : 'POST returns historical cancellation without resolve';
    await t.test(operation, t => exercise(t, cancelled, method, { historical: true }));
    for (const malformed of [{ disposition: 'rolled_back' }, { completedAt: null }, { revision: 3 }]) {
      await t.test(method + ' rejects ' + Object.keys(malformed)[0], t => exercise(t, cancelled, method, { historical: true, malformed }));
    }
    await t.test(method + ' missing stored resolution is unavailable without a write', t => exercise(t, cancelled, method, { historical: true, missing: true }));
    await t.test(method + ' running verified remains supported', t => exercise(t, running, method, { historical: false }));
  }
});
