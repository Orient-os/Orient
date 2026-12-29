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

test('default composition exposes neither V2 routes, evidence resolution nor writer 1.2', () => {
  assert.equal(createRoutes(new AgentService({})).review, undefined);
  const root = path.resolve(__dirname, '../../src');
  for (const file of fs.readdirSync(root, { recursive: true })) {
    if (!file.endsWith('.js') || ['project-reservation-writer.js', 'project-review-resolution.js'].includes(path.basename(file))) continue;
    assert.doesNotMatch(fs.readFileSync(path.join(root, file), 'utf8'),
      /project-reservation-writer|createReservationWriter|project-review-resolution|createProjectResolution|createSQLiteReviewResolution/, file);
  }
});

for (const mode of ['json', 'sqlite']) {
  for (const reason of ['outcome_unknown', 'reconciliation_conflict']) {
    test(mode + ' owner HTTP after real reconciliation and reopen: ' + reason, async t => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-runtime-review-'));
      let server, app;
      t.after(async () => {
        if (server?.listening) await new Promise(resolve => server.close(resolve));
        await app?.close();
        fs.rmSync(root, { recursive: true, force: true });
      });
      fs.mkdirSync(path.join(root, 'project'));
      const id = 'confirm-runtime';
      const first = await open(root, mode);
      let history, row;
      try {
        const answer = reason === 'outcome_unknown' ? null :
          { status: 'conflict', reason: 'operation_receipt_identity_conflict' };
        await scenario(first.db, 'runtime', { answer, reason });
        const saved = await first.db.executions.findById(id, options);
        assert.equal(saved.status, 'needs_review');
        assert.equal(saved.goal.status, 'needs_review');
        assert.equal(saved.agentLifecycle, 'needs_review');
        history = await first.db.events.findByExecutionId(id, options);
        row = await first.db.idempotency.findByKey(saved.steps[0].operationId, options);
        assert.equal(row.status, 'running');
      } finally { await first.close(); }
      app = await open(root, mode);
      const { ownerAuth, cookie, csrfToken } = await testOwnerSession();
      app.runtime.ownerSessionAuthorizer = value => ownerAuth.isActiveSession(value);
      app.runtime.requestExecutionCoordinator.ownerSessionAuthorizer = app.runtime.ownerSessionAuthorizer;
      server = createServer({ memoryRoutes: {}, agentRoutes: createRoutes(new AgentService(app.runtime)), ownerAuth });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const origin = 'http://127.0.0.1:' + server.address().port;
      const url = origin + '/owner/executions/' + id;
      const headers = { cookie, origin, 'x-orient-csrf': csrfToken, 'content-type': 'application/json' };
      const post = (suffix, body = {}) => fetch(url + suffix, { method: 'POST', headers, body: JSON.stringify(body) });
      assert.equal((await fetch(url + '/review')).status, 401);
      assert.equal((await fetch(url + '/review/resolve', { method: 'POST', headers: { cookie, origin } })).status, 403);
      const detail = await fetch(url + '/review', { headers });
      assert.equal(detail.status, 200);
      assert.deepEqual((await detail.json()).task.review, { reason, retryable: false });
      const lease = app.db.checkpoints.acquireResumeLease && t.mock.method(app.db.checkpoints, 'acquireResumeLease');
      for (let i = 0; i < 3; i++) {
        const reply = await post('/resume', { approval: { approvalId: 'already-consumed' } });
        assert.equal(reply.status, 409);
        const body = await reply.json();
        assert.equal(body.code, reason === 'outcome_unknown' ? 'PROJECT_EXECUTION_OUTCOME_UNKNOWN' :
          'PROJECT_EXECUTION_RECONCILIATION_CONFLICT');
        assert.equal(body.retryable, false);
        assert.equal(body.task.status, 'needs_review');
        assert.ok(!JSON.stringify(body).includes(row.key));
      }
      assert.equal(lease?.mock.callCount() || 0, 0);
      const response = await fetch(origin + '/owner/chat/' + id + '/response', { headers });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('x-orient-api-version'), 'v2');
      assert.deepEqual((await response.json()).task.review, { reason, retryable: false });
      assert.equal((await post('/cancel')).status, 409);
      const tasks = origin + '/api/v1/tasks';
      const item = await fetch(tasks + '/' + id, { headers });
      assert.equal(item.status, 200);
      const task = (await item.json()).task;
      assert.equal(task.status, 'needs_review');
      assert.deepEqual(task.review, { reason, retryable: false });
      const list = await fetch(tasks, { headers });
      assert.equal(list.status, 200);
      const page = await list.json();
      assert.equal(page.apiVersion, 'v2');
      assert.deepEqual(page.items.find(entry => entry.id === id).review, task.review);
      const stream = await fetch(origin + '/owner/chat/' + id + '/stream', {
        headers, signal: AbortSignal.timeout(5000)
      });
      assert.equal(stream.status, 200);
      const frames = await stream.text();
      assert.doesNotMatch(frames, /^retry:/m);
      assert.match(frames, /"status":"needs_review"/);
      assert.ok(frames.includes(reason));
      assert.doesNotMatch(frames, /"status":"(?:completed|failed)"|event: final/);
      const resolution = await post('/review/resolve');
      assert.equal(resolution.status, 503);
      assert.equal((await resolution.json()).code, 'PROJECT_REVIEW_STORE_NOT_PROVISIONED');
      assert.deepEqual(await app.db.events.findByExecutionId(id, options), history);
      assert.deepEqual(await app.db.idempotency.findByKey(row.key, options), row);
      const read = t.mock.method(app.db.checkpoints, 'findLatest', () => { throw Error('private'); });
      const failed = await post('/resume', { approval: { approvalId: 'spent' } });
      assert.equal(failed.status, 503);
      const error = await failed.json();
      assert.equal(error.task, undefined);
      assert.equal(error.retryable, false);
      assert.equal(error.code, 'PROJECT_EXECUTION_STATUS_UNCONFIRMED');
      const unreadable = await fetch(tasks + '/' + id, { headers });
      assert.equal(unreadable.status, 503);
      assert.equal((await unreadable.json()).retryable, false);
      read.mock.restore();
    });
  }
}
