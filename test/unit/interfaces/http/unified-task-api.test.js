'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const createAgentRoutes = require('../../../../src/interfaces/http/routes/agent.routes');
const createServer = require('../../../../src/interfaces/http/server');
const { once } = require('node:events');

function responseRecorder() {
  return {
    writeHead(status, headers) {
      this.status = status;
      this.headers = headers;
    },
    end(body) {
      this.body = body ? JSON.parse(body) : null;
    }
  };
}

test('v1 task events are cursor-paginated and redact untrusted event payloads', async () => {
  const source = [
    { id: 'event-1', executionId: 'exec-1', sequence: 1, timestamp: '2026-10-10T10:00:00.000Z', type: 'step.started', data: { stepId: 'step-1', tool: 'safe.tool', token: 'secret-value', status: 'running' } },
    { id: 'event-2', executionId: 'exec-1', sequence: 2, timestamp: '2026-10-10T10:00:01.000Z', type: 'step.completed', data: { stepId: 'step-1', status: 'completed', rawOutput: 'private output' } },
    { id: 'event-3', executionId: 'exec-1', sequence: 3, timestamp: '2026-10-10T10:00:02.000Z', type: 'goal.completed', data: { status: 'completed' } }
  ];
  const routes = createAgentRoutes({
    async getExecutionEvents(id, options) {
      assert.equal(id, 'exec-1');
      assert.deepEqual(options, { limit: 200 });
      return source;
    }
  });
  const res = responseRecorder();
  await routes.taskEvents({ url: '/api/v1/tasks/exec-1/events?limit=1' }, res, 'exec-1');
  assert.equal(res.status, 200);
  assert.equal(res.headers['Cache-Control'], 'no-store');
  assert.deepEqual(res.body, {
    apiVersion: 'v1',
    items: [{
      id: 'event-1',
      taskId: 'exec-1',
      sequence: 1,
      timestamp: '2026-10-10T10:00:00.000Z',
      type: 'step.started',
      stepId: 'step-1',
      outcome: 'running',
      details: { stepId: 'step-1', tool: 'safe.tool', status: 'running' }
    }],
    page: { limit: 1, nextCursor: 'event-1', hasMore: true, gapDetected: false }
  });
  assert.equal(JSON.stringify(res.body).includes('secret-value'), false);
  assert.equal(JSON.stringify(res.body).includes('private output'), false);

  const next = responseRecorder();
  await routes.taskEvents({ url: '/api/v1/tasks/exec-1/events?limit=1&after=event-1' }, next, 'exec-1');
  assert.equal(next.body.items[0].id, 'event-2');
  assert.equal(next.body.page.nextCursor, 'event-2');
});

test('v1 task events fail closed for expired cursors and invalid limits', async () => {
  const routes = createAgentRoutes({
    async getExecutionEvents() {
      return [{ id: 'new-event', sequence: 201, type: 'goal.updated', data: {} }];
    }
  });
  await assert.rejects(
    routes.taskEvents({ url: '/api/v1/tasks/exec-1/events?after=old-event' }, responseRecorder(), 'exec-1'),
    error => error.code === 'EVENT_CURSOR_NOT_FOUND' && error.statusCode === 409
  );
  await assert.rejects(
    routes.taskEvents({ url: '/api/v1/tasks/exec-1/events?limit=101' }, responseRecorder(), 'exec-1'),
    error => error.code === 'VALIDATION_ERROR' && error.statusCode === 400
  );
});

test('v1 task list maps only bounded durable execution summaries', async () => {
  const routes = createAgentRoutes({
    async listExecutionSummaries(options) {
      assert.deepEqual(options, { limit: 20, offset: 0 });
      return {
        total: 1,
        limit: 20,
        offset: 0,
        executions: [{
          executionId: 'exec-1',
          status: 'completed',
          currentStep: 2,
          startedAt: '2026-10-10T10:00:00.000Z',
          updatedAt: '2026-10-10T10:01:00.000Z',
          completedAt: '2026-10-10T10:01:00.000Z',
          cancellationRequested: false,
          tenantId: 'must-not-be-exposed',
          result: { private: 'must-not-be-exposed' }
        }]
      };
    }
  });
  const res = responseRecorder();
  await routes.tasks({ url: '/api/v1/tasks' }, res);

  assert.equal(res.status, 200);
  assert.equal(res.headers['Cache-Control'], 'no-store');
  assert.equal(res.headers['X-ORIENT-API-Version'], 'v1');
  assert.deepEqual(res.body, {
    apiVersion: 'v1',
    items: [{
      id: 'exec-1',
      status: 'completed',
      currentStep: 2,
      createdAt: '2026-10-10T10:00:00.000Z',
      updatedAt: '2026-10-10T10:01:00.000Z',
      completedAt: '2026-10-10T10:01:00.000Z',
      cancellationRequested: false,
      version: 1
    }],
    page: { limit: 20, offset: 0, total: 1 }
  });
});

test('v1 task list rejects invalid pagination', async () => {
  const routes = createAgentRoutes({
    async listExecutionSummaries() {
      assert.fail('invalid pagination must not reach the service');
    }
  });
  await assert.rejects(
    routes.tasks({ url: '/api/v1/tasks?limit=101' }, responseRecorder()),
    error => error.code === 'VALIDATION_ERROR' && error.statusCode === 400
  );
});

test('v1 task detail omits tenant identifiers and raw execution result', async () => {
  const routes = createAgentRoutes({
    async getExecutionStatus(id) {
      assert.equal(id, 'exec-2');
      return {
        executionId: id,
        status: 'running',
        tenantId: 'private-tenant',
        result: { secret: 'do-not-return' },
        currentStep: 1,
        startedAt: '2026-10-10T10:00:00.000Z'
      };
    }
  });
  const res = responseRecorder();
  await routes.task({}, res, 'exec-2');

  assert.deepEqual(res.body, {
    apiVersion: 'v1',
    task: {
      id: 'exec-2',
      status: 'running',
      currentStep: 1,
      createdAt: '2026-10-10T10:00:00.000Z',
      updatedAt: null,
      completedAt: null,
      cancellationRequested: false,
      agentLifecycle: null,
      version: 1
    }
  });
});

test('v1 task read endpoints remain behind the shared owner-session gate', async t => {
  const server = createServer({
    memoryRoutes: { home() {}, add() {}, delete() {} },
    agentRoutes: {
      async tasks(_req, res) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ apiVersion: 'v1', items: [] }));
      },
      async taskEvents(_req, res, id) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ apiVersion: 'v1', items: [{ taskId: id }] }));
      },
      async task(_req, res, id) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ apiVersion: 'v1', task: { id } }));
      }
    },
    ownerAuth: {
      enabled: true,
      authenticate(token) {
        return token === 'valid-session'
          ? { sessionId: 'session-1', csrfToken: 'csrf-1', expiresAt: Date.now() + 60000 }
          : null;
      }
    }
  });

  t.after(async () => {
    if (server.listening) {
      await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;

  const denied = await fetch(`${origin}/api/v1/tasks`);
  assert.equal(denied.status, 401);

  const list = await fetch(`${origin}/api/v1/tasks?limit=20`, {
    headers: { Cookie: 'orient_owner_session=valid-session' }
  });
  assert.equal(list.status, 200);
  assert.equal((await list.json()).apiVersion, 'v1');

  const deniedEvents = await fetch(`${origin}/api/v1/tasks/exec-3/events`);
  assert.equal(deniedEvents.status, 401);

  const events = await fetch(`${origin}/api/v1/tasks/exec-3/events`, {
    headers: { Cookie: 'orient_owner_session=valid-session' }
  });
  assert.equal(events.status, 200);
  assert.equal((await events.json()).items[0].taskId, 'exec-3');

  const detail = await fetch(`${origin}/api/v1/tasks/exec-3`, {
    headers: { Cookie: 'orient_owner_session=valid-session' }
  });
  assert.equal(detail.status, 200);
  assert.equal((await detail.json()).task.id, 'exec-3');
});


test('v1 task creation forwards the idempotency key and marks replay responses', async () => {
  const calls = [];
  const routes = createAgentRoutes({
    async createTask(input) {
      calls.push(input);
      return {
        replayed: calls.length > 1,
        task: {
          id: 'exec-created',
          status: 'completed',
          currentStep: 1,
          createdAt: '2026-10-10T10:00:00.000Z',
          updatedAt: '2026-10-10T10:00:01.000Z',
          completedAt: '2026-10-10T10:00:01.000Z',
          cancellationRequested: false,
          agentLifecycle: 'completed',
          version: 1
        }
      };
    }
  });

  const first = responseRecorder();
  await routes.createTask({
    headers: { 'idempotency-key': 'route-key-0001' }
  }, first, JSON.stringify({ goal: 'run one task' }));
  assert.equal(first.status, 201);
  assert.equal(first.headers.Location, '/api/v1/tasks/exec-created');
  assert.equal(first.body.replayed, false);
  assert.equal(calls[0].goal, 'run one task');
  assert.equal(calls[0].idempotencyKey, 'route-key-0001');

  const replay = responseRecorder();
  await routes.createTask({
    headers: { 'idempotency-key': 'route-key-0001' }
  }, replay, JSON.stringify({ goal: 'run one task' }));
  assert.equal(replay.status, 200);
  assert.equal(replay.body.replayed, true);
  assert.equal(calls.length, 2);
});

test('v1 task creation rejects malformed JSON before calling the service', async () => {
  const routes = createAgentRoutes({
    async createTask() {
      assert.fail('malformed JSON must not reach task creation');
    }
  });
  await assert.rejects(
    routes.createTask({ headers: {} }, responseRecorder(), '{'),
    error => error.code === 'INVALID_JSON'
  );
});


test('POST v1 task creation requires the owner session and same-origin request', async t => {
  let created = 0;
  const server = createServer({
    memoryRoutes: { home() {}, add() {}, delete() {} },
    agentRoutes: {
      async createTask(_req, res, body) {
        created += 1;
        const payload = JSON.parse(body);
        assert.equal(payload.goal, 'authorized task');
        res.writeHead(201, { 'Content-Type': 'application/json', Location: '/api/v1/tasks/exec-created' });
        res.end(JSON.stringify({ apiVersion: 'v1', task: { id: 'exec-created' }, replayed: false }));
      }
    },
    ownerAuth: {
      enabled: true,
      authenticate(token) {
        return token === 'valid-session'
          ? { sessionId: 'session-1', csrfToken: 'csrf-1', expiresAt: Date.now() + 60000 }
          : null;
      }
    }
  });

  t.after(async () => {
    if (server.listening) {
      await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const payload = JSON.stringify({ goal: 'authorized task', idempotencyKey: 'api-key-0001' });

  const unauthenticated = await fetch(`${origin}/api/v1/tasks`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: payload
  });
  assert.equal(unauthenticated.status, 401);

  const wrongOrigin = await fetch(`${origin}/api/v1/tasks`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: 'http://attacker.invalid',
      Cookie: 'orient_owner_session=valid-session'
    },
    body: payload
  });
  assert.equal(wrongOrigin.status, 403);
  assert.equal(created, 0);

  const authorized = await fetch(`${origin}/api/v1/tasks`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: origin,
      Cookie: 'orient_owner_session=valid-session'
    },
    body: payload
  });
  assert.equal(authorized.status, 201);
  assert.equal((await authorized.json()).task.id, 'exec-created');
  assert.equal(created, 1);
});


test('authenticated user sessions can read only their own task summaries', async t => {
  const principals = [];
  const server = createServer({
    memoryRoutes: { home() {}, add() {}, delete() {} },
    agentRoutes: {
      async tasks(_req, res, principal) {
        principals.push(principal);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ apiVersion: 'v1', items: [] }));
      }
    },
    ownerAuth: {
      enabled: true,
      authenticate(token) {
        return token === 'valid-owner-session'
          ? { sessionId: 'owner-session', csrfToken: 'owner-csrf', expiresAt: Date.now() + 60000 }
          : null;
      }
    },
    userSessionResolver(req) {
      const cookie = req.headers.cookie || '';
      const match = cookie.match(/(?:^|;\\s*)orient_user_session=(user-a|user-b)(?:;|$)/);
      if (!match) return null;
      return { userId: match[1], sessionId: 'session-' + match[1] };
    }
  });

  t.after(async () => {
    if (server.listening) {
      await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;

  for (const userId of ['user-a', 'user-b']) {
    const response = await fetch(`${origin}/api/v1/tasks`, {
      headers: { Cookie: 'orient_user_session=' + userId }
    });
    assert.equal(response.status, 200);
    assert.equal((await response.json()).apiVersion, 'v1');
  }

  const owner = await fetch(`${origin}/api/v1/tasks`, {
    headers: { Cookie: 'orient_owner_session=valid-owner-session' }
  });
  assert.equal(owner.status, 200);
  assert.deepEqual(principals, [
    { tenantId: 'local', userId: 'user-a', role: 'user', sessionId: 'session-user-a' },
    { tenantId: 'local', userId: 'user-b', role: 'user', sessionId: 'session-user-b' },
    { tenantId: 'local', userId: 'owner', role: 'owner', sessionId: 'owner-session' }
  ]);
});

test('user sessions are confined to caller-scoped v1 task reads', async t => {
  const calls = [];
  const server = createServer({
    memoryRoutes: { home() {}, add() {}, delete() {} },
    agentRoutes: {
      async tasks(_req, res, principal) {
        calls.push({ route: 'tasks', principal });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ apiVersion: 'v1', items: [] }));
      },
      async task(_req, res, id, principal) {
        calls.push({ route: 'task', id, principal });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ apiVersion: 'v1', task: { id } }));
      },
      async taskEvents(_req, res, id, principal) {
        calls.push({ route: 'taskEvents', id, principal });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ apiVersion: 'v1', items: [] }));
      },
      async createTask() {
        calls.push({ route: 'createTask' });
      }
    },
    ownerAuth: {
      enabled: true,
      authenticate() {
        return null;
      }
    },
    userSessionResolver(req) {
      const cookie = req.headers.cookie || '';
      const match = cookie.match(/(?:^|;\s*)orient_user_session=user-a(?:;|$)/);
      if (!match) return null;
      return { userId: 'user-a', sessionId: 'session-user-a' };
    }
  });

  t.after(async () => {
    if (server.listening) {
      await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const userHeaders = { Cookie: 'orient_user_session=user-a' };

  for (const path of ['/api/v1/tasks', '/api/v1/tasks/exec-1', '/api/v1/tasks/exec-1/events']) {
    const response = await fetch(`${origin}${path}`, { headers: userHeaders });
    assert.equal(response.status, 200, path);
  }
  assert.deepEqual(calls, [
    { route: 'tasks', principal: { tenantId: 'local', userId: 'user-a', role: 'user', sessionId: 'session-user-a' } },
    { route: 'task', id: 'exec-1', principal: { tenantId: 'local', userId: 'user-a', role: 'user', sessionId: 'session-user-a' } },
    { route: 'taskEvents', id: 'exec-1', principal: { tenantId: 'local', userId: 'user-a', role: 'user', sessionId: 'session-user-a' } }
  ]);

  const denied = [
    { path: '/owner', method: 'GET' },
    { path: '/api/v1/executions/exec-1', method: 'GET' },
    { path: '/memory', method: 'GET' },
    { path: '/api/v1/tasks/exec-1/approvals/approval-1', method: 'GET' },
    { path: '/api/v1/tasks', method: 'POST', body: '{"goal":"x"}', headers: { 'Content-Type': 'application/json', Origin: origin } },
    { path: '/api/v1/tasks/exec-1', method: 'DELETE', headers: { Origin: origin } }
  ];
  for (const entry of denied) {
    const response = await fetch(`${origin}${entry.path}`, {
      method: entry.method,
      headers: { ...userHeaders, ...(entry.headers || {}) },
      ...(entry.body ? { body: entry.body } : {})
    });
    assert.equal(response.status, 401, `${entry.method} ${entry.path}`);
    assert.equal((await response.json()).code, 'OWNER_AUTH_REQUIRED', `${entry.method} ${entry.path}`);
  }
  assert.equal(calls.length, 3);

  const unauthenticated = await fetch(`${origin}/api/v1/tasks`);
  assert.equal(unauthenticated.status, 401);
  assert.equal((await unauthenticated.json()).code, 'OWNER_AUTH_REQUIRED');
});
