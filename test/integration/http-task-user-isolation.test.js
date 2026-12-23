'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');

const AgentRegistry = require('../../src/core/agent/boundary/agent-registry');
const { registerDefaultAgents } = require('../../src/core/agent/catalog/default-agents');
const PlannerService = require('../../src/application/planner/planner.service');
const PlanValidator = require('../../src/core/planning/validation/plan-validator');
const Replanner = require('../../src/core/planning/replanning/replanner');
const DecisionEngine = require('../../src/core/agent/decision/decision-engine');
const RecoveryEngine = require('../../src/core/agent/recovery/recovery-engine');
const AgentOrchestrator = require('../../src/core/agent/orchestrator/agent-orchestrator');
const ToolRegistry = require('../../src/core/tools/tool.registry');
const OrientRuntime = require('../../src/core/runtime/orient-runtime');
const SqlitePersistence = require('../../src/infrastructure/persistence/sqlite/sqlite-persistence');
const JsonPersistence = require('../../src/infrastructure/persistence/json-persistence');
const {
  preflightPersistence,
  verifyInitializedPersistence
} = require('../../src/infrastructure/persistence/contracts/persistence-adapter-contract');
const { createPersistencePrincipal } = require('../../src/core/security/persistence-principal');
const AgentService = require('../../src/application/agent/agent.service');
const createAgentRoutes = require('../../src/interfaces/http/routes/agent.routes');
const createServer = require('../../src/interfaces/http/server');

const TENANT_ID = 'tenant-http-task-isolation';

function createOwnerAuth() {
  return {
    enabled: true,
    authenticate(token) {
      return token === 'valid-owner-session'
        ? { sessionId: 'owner-session-1', csrfToken: 'owner-csrf', expiresAt: Date.now() + 60000 }
        : null;
    },
    status() {
      return { passwordChangeRequired: false };
    }
  };
}

function createUserSessionResolver(req) {
  const cookie = req.headers.cookie || '';
  const match = cookie.match(/(?:^|;\s*)orient_user_session=(user-a|user-b)(?:;|$)/);
  if (!match) return null;
  return { userId: match[1], sessionId: 'session-' + match[1] };
}

async function createHarness(t, adapter) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-http-task-isolation-'));
  const persistence = adapter === 'json'
    ? new JsonPersistence({ rootDir: root })
    : new SqlitePersistence({ filePath: path.join(root, 'orient.db') });

  const seededExecutions = [
    { executionId: 'exec-user-a', requestId: 'req-a', userId: 'user-a', status: 'completed' },
    { executionId: 'exec-user-b', requestId: 'req-b', userId: 'user-b', status: 'completed' },
    { executionId: 'exec-owner', requestId: 'req-owner', userId: 'owner', status: 'completed' },
    { executionId: 'exec-other-tenant', requestId: 'req-foreign-tenant', userId: 'user-a', status: 'completed', tenantId: 'other-tenant' }
  ];
  for (const seed of seededExecutions) {
    const tenantId = seed.tenantId ?? TENANT_ID;
    const persistencePrincipal = createPersistencePrincipal({
      tenantId, userId: seed.userId, role: seed.userId === 'owner' ? 'owner' : 'user', sessionId: 'seed'
    });
    await persistence.executions.insert({
      executionId: seed.executionId,
      requestId: seed.requestId,
      userId: seed.userId,
      status: seed.status,
      result: { secret: seed.executionId },
      metadata: { tenantId, userId: seed.userId },
      startedAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:01:00.000Z'
    }, { tenantId, persistencePrincipal });
  }

  const seededEvents = [
    { id: 'event-user-a-1', executionId: 'exec-user-a', type: 'execution.completed', userId: 'user-a' },
    { id: 'event-user-b-1', executionId: 'exec-user-b', type: 'execution.completed', userId: 'user-b' },
    { id: 'event-owner-1', executionId: 'exec-owner', type: 'execution.completed', userId: 'owner' },
    { id: 'event-foreign', executionId: 'exec-user-a', type: 'execution.completed', userId: 'user-b' },
    { id: 'event-orphan', executionId: 'exec-orphan', type: 'execution.completed', userId: 'user-a' }
  ];
  for (const event of seededEvents) {
    const persistencePrincipal = createPersistencePrincipal({
      tenantId: TENANT_ID, userId: event.userId, role: event.userId === 'owner' ? 'owner' : 'user', sessionId: 'seed'
    });
    await persistence.events.append({
      id: event.id,
      type: event.type,
      executionId: event.executionId,
      data: { tenantId: TENANT_ID, userId: event.userId, status: 'completed' }
    }, { tenantId: TENANT_ID, persistencePrincipal });
  }

  // Model legacy records that could predate the current write contract.
  const legacy = [
    { id: 'exec-unowned', executionId: 'exec-unowned', status: 'completed', metadata: { tenantId: TENANT_ID } },
    { id: 'exec-conflict', executionId: 'exec-conflict', status: 'completed', userId: 'user-a',
      metadata: { tenantId: TENANT_ID, userId: 'user-b' } }
  ];
  if (adapter === 'sqlite') {
    for (const execution of legacy) {
      persistence.db.run('INSERT INTO executions(execution_id,payload,updated_at) VALUES (?, ?, ?)',
        [execution.executionId, JSON.stringify(execution), '2026-01-01T00:00:00.000Z']);
    }
  } else {
    const file = persistence.executions.filePath;
    const executions = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify([...executions, ...legacy]));
  }

  const agentRegistry = new AgentRegistry();
  registerDefaultAgents(agentRegistry);
  const toolRegistry = new ToolRegistry();
  const agentOrchestrator = new AgentOrchestrator({
    planner: new PlannerService(),
    planValidator: new PlanValidator({ maxSteps: 5, toolRegistry }),
    replanner: new Replanner({ maxReplans: 1 }),
    decisionEngine: new DecisionEngine(),
    recoveryEngine: new RecoveryEngine()
  });

  const resolvedCapabilities = preflightPersistence({
    mode: adapter,
    profile: 'local',
    enabledCapabilities: []
  });
  const persistenceCapabilities = verifyInitializedPersistence({
    mode: adapter,
    persistence,
    resolved: resolvedCapabilities
  });

  const runtime = new OrientRuntime({
    toolRegistry,
    agentOrchestrator,
    persistence,
    tenantId: TENANT_ID,
    userId: 'owner',
    agentRegistry,
    deferPersistenceStartup: true,
    persistenceCapabilities
  });
  const agentService = new AgentService(runtime);
  const server = createServer({
    memoryRoutes: { home() {}, add() {}, delete() {} },
    agentRoutes: createAgentRoutes(agentService),
    ownerAuth: createOwnerAuth(),
    userSessionResolver: createUserSessionResolver,
    callerScopedTaskReads: true,
    tenantId: TENANT_ID,
    ownerId: 'owner'
  });

  t.after(async () => {
    if (server.listening) {
      await new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
      });
    }
    try {
      await runtime.shutdown({ cancelQueued: false });
    } finally {
      if (typeof persistence.close === 'function') persistence.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  return { origin };
}

async function getJson(origin, pathname, cookie) {
  const response = await fetch(origin + pathname, {
    headers: cookie ? { Cookie: cookie } : {}
  });
  const body = await response.json().catch(() => null);
  return { status: response.status, body };
}

async function getRaw(origin, pathname, cookie) {
  const response = await fetch(origin + pathname, {
    headers: cookie ? { Cookie: cookie } : {}
  });
  return { status: response.status, body: await response.text() };
}

for (const adapter of ['sqlite', 'json']) {
  test(`v1 task reads isolate persisted executions and events by authenticated user (${adapter})`, async t => {
    const { origin } = await createHarness(t, adapter);
    const userA = { Cookie: 'orient_user_session=user-a' };
    const userB = { Cookie: 'orient_user_session=user-b' };
    const owner = { Cookie: 'orient_owner_session=valid-owner-session' };

    await t.test('list returns only the caller own persisted tasks', async () => {
      const listA = await getJson(origin, '/api/v1/tasks?userId=user-b', userA.Cookie);
      assert.equal(listA.status, 200);
      assert.deepEqual(listA.body.items.map(item => item.id), ['exec-user-a']);
      assert.equal(listA.body.page.total, 1);

      const listB = await getJson(origin, '/api/v1/tasks', userB.Cookie);
      assert.equal(listB.status, 200);
      assert.deepEqual(listB.body.items.map(item => item.id), ['exec-user-b']);
      assert.equal(listB.body.page.total, 1);

      const listOwner = await getJson(origin, '/api/v1/tasks', owner.Cookie);
      assert.equal(listOwner.status, 200);
      assert.deepEqual(listOwner.body.items.map(item => item.id), ['exec-owner']);
      assert.equal(listOwner.body.page.total, 1);
    });

    await t.test('owner reads the owner task detail through the real route', async () => {
      const detail = await getJson(origin, '/api/v1/tasks/exec-owner', owner.Cookie);
      assert.equal(detail.status, 200);
      assert.equal(detail.body.task.id, 'exec-owner');
    });

    await t.test('task detail denies another user task and never leaks it', async () => {
      const ownA = await getJson(origin, '/api/v1/tasks/exec-user-a', userA.Cookie);
      assert.equal(ownA.status, 200);
      assert.equal(ownA.body.task.id, 'exec-user-a');

      const foreignAB = await getJson(origin, '/api/v1/tasks/exec-user-b?userId=user-b&role=owner', userA.Cookie);
      assert.equal(foreignAB.status, 404);

      const ownB = await getJson(origin, '/api/v1/tasks/exec-user-b', userB.Cookie);
      assert.equal(ownB.status, 200);
      assert.equal(ownB.body.task.id, 'exec-user-b');

      const foreignBA = await getJson(origin, '/api/v1/tasks/exec-user-a', userB.Cookie);
      assert.equal(foreignBA.status, 404);
    });

    await t.test('foreign task detail has the exact same response body as a missing task', async () => {
      const foreign = await getRaw(origin, '/api/v1/tasks/exec-user-b', userA.Cookie);
      const missing = await getRaw(origin, '/api/v1/tasks/does-not-exist', userA.Cookie);
      assert.equal(foreign.status, 404);
      assert.equal(missing.status, 404);
      assert.equal(foreign.body, missing.body);
      for (const id of ['exec-other-tenant', 'exec-unowned', 'exec-conflict', 'exec-owner']) {
        assert.deepEqual(await getRaw(origin, '/api/v1/tasks/' + id, userA.Cookie), missing, id);
      }
    });

    await t.test('task events deny another user task and return only caller events', async () => {
      const ownA = await getJson(origin, '/api/v1/tasks/exec-user-a/events', userA.Cookie);
      assert.equal(ownA.status, 200);
      assert.deepEqual(ownA.body.items.map(item => item.id), ['event-user-a-1']);

      const foreignAB = await getJson(origin, '/api/v1/tasks/exec-user-b/events?userId=user-b', userA.Cookie);
      assert.equal(foreignAB.status, 404);

      const ownB = await getJson(origin, '/api/v1/tasks/exec-user-b/events', userB.Cookie);
      assert.equal(ownB.status, 200);
      assert.deepEqual(ownB.body.items.map(item => item.id), ['event-user-b-1']);

      const foreignBA = await getJson(origin, '/api/v1/tasks/exec-user-a/events', userB.Cookie);
      assert.equal(foreignBA.status, 404);

      const missing = await getRaw(origin, '/api/v1/tasks/does-not-exist/events', userA.Cookie);
      assert.equal(missing.status, 404);
      for (const id of ['exec-user-b', 'exec-orphan', 'exec-other-tenant', 'exec-conflict', 'exec-unowned']) {
        assert.deepEqual(await getRaw(origin, '/api/v1/tasks/' + id + '/events', userA.Cookie), missing, id);
      }
    });

    await t.test('owner reads only the owner task events through the real route', async () => {
      const events = await getJson(origin, '/api/v1/tasks/exec-owner/events', owner.Cookie);
      assert.equal(events.status, 200);
      assert.deepEqual(events.body.items.map(item => item.id), ['event-owner-1']);
    });

    await t.test('unauthenticated callers cannot use any of the three task reads', async () => {
      for (const route of ['/api/v1/tasks', '/api/v1/tasks/exec-user-a', '/api/v1/tasks/exec-user-a/events']) {
        const denied = await getJson(origin, route);
        assert.equal(denied.status, 401);
        assert.equal(denied.body.code, 'OWNER_AUTH_REQUIRED');
      }
    });

    await t.test('user sessions stay denied on owner-only and mutating routes', async () => {
      const denied = [
        { path: '/owner', method: 'GET' },
        { path: '/api/v1/executions/exec-user-a', method: 'GET' },
        { path: '/memory', method: 'GET' },
        { path: '/api/v1/tasks/exec-user-a/approvals/approval-1', method: 'GET' },
        { path: '/api/v1/tasks', method: 'POST', body: '{"goal":"x"}', headers: { 'Content-Type': 'application/json', Origin: origin } },
        { path: '/api/v1/tasks/exec-user-a', method: 'DELETE', headers: { Origin: origin } }
      ];
      for (const entry of denied) {
        const response = await fetch(origin + entry.path, {
          method: entry.method,
          headers: { ...userA, ...(entry.headers || {}) },
          ...(entry.body ? { body: entry.body } : {})
        });
        assert.equal(response.status, 401, `${entry.method} ${entry.path}`);
        assert.equal((await response.json()).code, 'OWNER_AUTH_REQUIRED', `${entry.method} ${entry.path}`);
      }
    });
  });
}
