'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');

const createServer = require('../../../../src/interfaces/http/server');
const { createPersistencePrincipal } = require('../../../../src/core/security/persistence-principal');
const createAgentRoutes = require('../../../../src/interfaces/http/routes/agent.routes');
const {
  assertPersistencePrincipal
} = require('../../../../src/infrastructure/persistence/postgres/persistence-principal');

function createOwnerAuth() {
  return {
    enabled: true,
    authenticate(token) {
      return token === 'valid-session-token'
        ? { sessionId: 'authenticated-session-123', csrfToken: 'csrf-proof' }
        : null;
    },
    status() {
      return { passwordChangeRequired: false };
    },
    verifyCsrf(session, token) {
      return session?.sessionId === 'authenticated-session-123' && token === 'csrf-proof';
    }
  };
}

async function withServer(server, run) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  try {
    await run(origin);
  } finally {
    await new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
    });
  }
}

test('owner HTTP routes issue persistence principal from authenticated session and ignore forged request identity', async () => {
  const observed = {
    profileGet: null,
    profileUpdate: null,
    chatList: null,
    chatAppend: null,
    historyResolver: null,
    taskCreate: null
  };
  const ownerProfile = {
    async get(principal) {
      assertPersistencePrincipal(principal);
      observed.profileGet = principal;
      return { version: 1, mode: 'standard', workingPreferences: '', updatedAt: null };
    },
    async update(payload, principal) {
      assertPersistencePrincipal(principal);
      observed.profileUpdate = { principal, payload };
      return { version: 1, mode: payload.mode, workingPreferences: '', updatedAt: null };
    }
  };
  const ownerChatStore = {
    async list(principal) {
      assertPersistencePrincipal(principal);
      observed.chatList = principal;
      return [];
    },
    async append(message, principal) {
      assertPersistencePrincipal(principal);
      observed.chatAppend = { message, principal };
      return { message, replayed: false };
    },
    async clear(principal) {
      assertPersistencePrincipal(principal);
      return { cleared: true };
    }
  };
  const agentRoutes = {
    async createTask(req, res, body, ownerSessionContext, principal) {
      assertPersistencePrincipal(principal);
      observed.taskCreate = { body: JSON.parse(body), ownerSessionContext, principal };
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ task: { id: 'task-http-principal' } }));
    }
  };
  const server = createServer({
    memoryRoutes: {},
    agentRoutes,
    ownerAuth: createOwnerAuth(),
    ownerProfile,
    ownerChatStore,
    ownerChatHistoryResolver: async (messages, principal) => {
      assertPersistencePrincipal(principal);
      observed.historyResolver = principal;
    },
    tenantId: 'tenant-from-server-config',
    ownerId: 'canonical-owner'
  });

  await withServer(server, async origin => {
    const cookie = 'orient_owner_session=valid-session-token';
    const forgedHeaders = {
      Cookie: cookie,
      'x-orient-tenant-id': 'attacker-tenant',
      'x-orient-owner-id': 'attacker-owner'
    };

    const profileRead = await fetch(origin + '/owner/profile?tenantId=attacker-query', {
      headers: forgedHeaders
    });
    assert.equal(profileRead.status, 200);

    const profileWrite = await fetch(origin + '/owner/profile', {
      method: 'PUT',
      headers: {
        ...forgedHeaders,
        Origin: origin,
        'content-type': 'application/json',
        'x-orient-csrf': 'csrf-proof'
      },
      body: JSON.stringify({
        mode: 'plan-only',
        tenantId: 'attacker-body-tenant',
        ownerId: 'attacker-body-owner',
        sessionId: 'attacker-body-session'
      })
    });
    assert.equal(profileWrite.status, 200);

    const history = await fetch(origin + '/owner/chat/history?ownerId=attacker', {
      headers: forgedHeaders
    });
    assert.equal(history.status, 200);

    const chat = await fetch(origin + '/owner/chat', {
      method: 'POST',
      headers: {
        ...forgedHeaders,
        Origin: origin,
        'content-type': 'application/json',
        'x-orient-csrf': 'csrf-proof'
      },
      body: JSON.stringify({
        message: 'Run a safe diagnostic',
        displayMessage: 'Please inspect the project',
        tenantId: 'attacker-body-tenant',
        ownerId: 'attacker-body-owner'
      })
    });
    assert.equal(chat.status, 201);
  });

  for (const principal of [
    observed.profileGet,
    observed.profileUpdate?.principal,
    observed.chatList,
    observed.chatAppend?.principal,
    observed.historyResolver,
    observed.taskCreate?.principal
  ]) {
    assert.ok(principal, 'every owner persistence operation must receive a principal');
    assert.deepEqual(principal, {
      tenantId: 'tenant-from-server-config',
      userId: 'canonical-owner',
      role: 'owner',
      sessionId: 'authenticated-session-123'
    });
  }
  assert.equal(observed.profileUpdate.payload.tenantId, 'attacker-body-tenant');
  assert.equal(observed.taskCreate.ownerSessionContext.sessionId, 'authenticated-session-123');
  assert.equal(Object.hasOwn(observed.taskCreate.ownerSessionContext, 'persistencePrincipal'), false);
});

test('agent route callbacks preserve the same validated persistence principal through task creation and final answer', async () => {
  const principal = Object.freeze({
    tenantId: 'tenant-callback',
    userId: 'owner-callback',
    role: 'owner',
    sessionId: 'session-callback'
  });
  const callbacks = [];
  let createTaskArgs = null;
  const agentService = {
    async createTask(args) {
      createTaskArgs = args;
      return { task: { id: 'task-callback' }, replayed: false };
    },
    async getExecutionStatus() {
      return { executionId: 'task-callback', status: 'completed' };
    },
    async getExecutionEvents() {
      return [];
    },
    async getExecutionApprovals() {
      return [];
    },
    async getFinalAnswer() {
      return { text: 'Completed safely.' };
    }
  };
  const routes = createAgentRoutes(agentService, {
    onTaskCreated: async event => callbacks.push({ type: 'created', principal: event.persistencePrincipal }),
    onFinalAnswer: async event => callbacks.push({ type: 'answer', principal: event.persistencePrincipal })
  });
  const response = {
    statusCode: null,
    headers: null,
    body: '',
    writeHead(statusCode, headers) { this.statusCode = statusCode; this.headers = headers; },
    end(body) { this.body = body || ''; }
  };
  const request = { headers: { 'idempotency-key': 'idem-callback' }, ownerChatMessageId: 'message-callback' };

  await routes.createTask(request, response, { goal: 'Do a safe task' }, {
    sessionId: 'authenticated-session-callback'
  }, principal);
  await routes.taskResponse(request, response, 'task-callback', principal);

  assert.deepEqual(callbacks.map(item => item.type), ['created', 'answer']);
  assert.equal(createTaskArgs.persistencePrincipal, principal);
  assert.equal(createTaskArgs.ownerSessionContext.sessionId, 'authenticated-session-callback');
  assert.equal(callbacks[0].principal, principal);
  assert.equal(callbacks[1].principal, principal);
});


test('user persistence principal is built only from the authenticated session and never from request identity fields', async () => {
  const observedPrincipals = [];
  const server = createServer({
    memoryRoutes: {},
    agentRoutes: {},
    tenantId: 'tenant-from-server-config',
    userSessionResolver(req) {
      return req.headers.cookie === 'orient_user_session=valid-user-token'
        ? { userId: 'user-record-123', sessionId: 'user-session-456' }
        : null;
    },
    websiteHandler(req, res) {
      observedPrincipals.push(req.persistencePrincipal);
      res.writeHead(204);
      res.end();
    }
  });

  await withServer(server, async origin => {
    const response = await fetch(origin + '/api/auth/me?userId=query-forgery&role=owner&tenantId=query-forgery', {
      method: 'POST',
      headers: {
        Cookie: 'orient_user_session=valid-user-token',
        'content-type': 'application/json',
        'x-orient-user-id': 'header-forgery',
        'x-orient-role': 'owner',
        'x-orient-tenant-id': 'header-tenant-forgery'
      },
      body: JSON.stringify({
        userId: 'body-forgery',
        role: 'owner',
        tenantId: 'body-tenant-forgery',
        sessionId: 'body-session-forgery'
      })
    });
    assert.equal(response.status, 204);
    const anonymous = await fetch(origin + '/api/auth/me');
    assert.equal(anonymous.status, 204);
  });

  assert.ok(observedPrincipals[0]);
  assert.deepEqual(observedPrincipals[0], {
    tenantId: 'tenant-from-server-config',
    userId: 'user-record-123',
    role: 'user',
    sessionId: 'user-session-456'
  });
  assert.equal(Object.isFrozen(observedPrincipals[0]), true);
  assert.equal(observedPrincipals[0].ownerId, 'user-record-123');
  assert.equal(observedPrincipals[1], null, 'an anonymous request must not receive a persistence principal');
});

test('valid user session and unauthenticated requests remain blocked from Runtime routes', async () => {
  let runtimeCalls = 0;
  const server = createServer({
    memoryRoutes: {},
    agentRoutes: {
      async createTask() { runtimeCalls += 1; }
    },
    ownerAuth: createOwnerAuth(),
    tenantId: 'tenant-from-server-config',
    userSessionResolver(req) {
      return req.headers.cookie === 'orient_user_session=valid-user-token'
        ? { userId: 'user-record-123', sessionId: 'user-session-456' }
        : null;
    }
  });

  await withServer(server, async origin => {
    const userRequest = await fetch(origin + '/api/v1/tasks', {
      method: 'POST',
      headers: {
        Cookie: 'orient_user_session=valid-user-token',
        'content-type': 'application/json',
        Origin: origin
      },
      body: JSON.stringify({ goal: 'must not execute' })
    });
    assert.equal(userRequest.status, 401);

    for (const cookie of [null, 'orient_user_session=disabled-user-token', 'orient_user_session=expired-user-token']) {
      const headers = { 'content-type': 'application/json', Origin: origin };
      if (cookie) headers.Cookie = cookie;
      const anonymousRequest = await fetch(origin + '/api/v1/tasks', {
        method: 'POST', headers, body: JSON.stringify({ goal: 'must not execute' })
      });
      assert.equal(anonymousRequest.status, 401);
    }
  });

  assert.equal(runtimeCalls, 0);
});


test('a user principal remains blocked from Runtime even when owner authentication is not composed', async () => {
  let runtimeCalls = 0;
  let memoryCalls = 0;
  const server = createServer({
    memoryRoutes: { add() { memoryCalls += 1; }, home() {}, delete() {} },
    agentRoutes: {
      async createTask() { runtimeCalls += 1; }
    },
    tenantId: 'tenant-from-server-config',
    userSessionResolver(req) {
      return (req.headers.cookie || '').includes('orient_user_session=valid-user-token')
        ? { userId: 'user-record-123', sessionId: 'user-session-456' }
        : null;
    }
  });

  await withServer(server, async origin => {
    const response = await fetch(origin + '/api/v1/tasks', {
      method: 'POST',
      headers: {
        Cookie: 'orient_owner_session=invalid-owner; orient_user_session=valid-user-token',
        'content-type': 'application/json'
      },
      body: JSON.stringify({ goal: 'must not execute' })
    });
    assert.equal(response.status, 401);
    const memoryResponse = await fetch(origin + '/memory/add', {
      method: 'POST',
      headers: { Cookie: 'orient_user_session=valid-user-token', 'content-type': 'application/json' },
      body: '{}'
    });
    assert.equal(memoryResponse.status, 401);
  });

  assert.equal(runtimeCalls, 0);
  assert.equal(memoryCalls, 0);
});


test('task streaming rejects missing and mismatched persistence scopes before reading any execution', async () => {
  const routes = createAgentRoutes({
    runtime: { tenantId: 'tenant-a' },
    getExecutionStatus() { assert.fail('invalid scope must not read execution status'); }
  });
  const foreignPrincipal = createPersistencePrincipal({
    tenantId: 'tenant-b', userId: 'owner', role: 'owner', sessionId: 'session-a'
  });
  await assert.rejects(routes.taskStream({}, {}, 'execution-a'), { code: 'PERSISTENCE_PRINCIPAL_REQUIRED' });
  await assert.rejects(
    routes.taskStream({}, {}, 'execution-a', foreignPrincipal),
    { code: 'TENANT_PERSISTENCE_MISMATCH' }
  );
});
