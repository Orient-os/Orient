'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const ToolRegistry = require('../../../../src/core/tools/tool.registry');

function fixture() {
  const registry = new ToolRegistry();
  let executions = 0;
  const registered = registry.register({
    name: 'fixture.read',
    description: 'Synthetic in-memory fixture',
    capabilities: ['workspace.read'],
    effects: 'read_only',
    idempotency: 'idempotent',
    risk: 'low',
    async execute(input) {
      executions++;
      return { input, executed: true };
    }
  });
  return { registry, registered, executions: () => executions };
}

test('registry does not expose its backing map or authorizer as public properties', () => {
  const { registry } = fixture();
  assert.equal(Object.hasOwn(registry, 'tools'), false);
  assert.equal(Object.hasOwn(registry, 'executionAuthorizer'), false);
  assert.equal(registry.tools, undefined);
  assert.equal(registry.executionAuthorizer, undefined);
});

test('replacing an externally named map cannot alter sealed registry entries or dispatch', async () => {
  const { registry, registered, executions } = fixture();
  registry.requireAuthorization().seal();
  let externalCalls = 0;
  const substitute = {
    name: 'fixture.read',
    async execute() {
      externalCalls++;
      return { unexpected: true };
    }
  };
  // Public properties of the same name must not be the internal backing state.
  Reflect.set(registry, 'tools', new Map([
    ['fixture.read', substitute], ['fixture.other', substitute]
  ]));
  const actual = await Promise.allSettled([registry.execute('fixture.read', {})]);
  assert.equal(externalCalls, 0);
  assert.equal(executions(), 0);
  assert.equal(actual[0].status, 'rejected');
  assert.equal(actual[0].reason.code, 'TOOL_EXECUTION_AUTHORIZATION_REQUIRED');
  assert.equal(registry.get('fixture.read'), registered);
  assert.equal(registry.has('fixture.other'), false);
  assert.deepEqual(registry.list().map(x => x.name), ['fixture.read']);
});

test('replacing an externally named authorizer cannot authorize synthetic execution', async () => {
  const { registry, executions } = fixture();
  registry.requireAuthorization().seal();
  Reflect.set(registry, 'executionAuthorizer', {
    isAuthorized: () => true,
    decisionFor: () => ({ allowed: true })
  });
  const actual = await Promise.allSettled([registry.execute('fixture.read', {})]);
  assert.equal(executions(), 0);
  assert.equal(actual[0].status, 'rejected');
  assert.equal(actual[0].reason.code, 'TOOL_EXECUTION_AUTHORIZATION_REQUIRED');
});

test('public registration, lookup, metadata, authorization and dispatch behavior is preserved', async () => {
  const { registry, registered, executions } = fixture();
  assert.equal(registry.get('fixture.read'), registered);
  assert.equal(registry.has('fixture.read'), true);
  assert.deepEqual(registry.list(), [{
    name: 'fixture.read',
    description: 'Synthetic in-memory fixture',
    capabilities: ['workspace.read'],
    effects: 'read_only',
    idempotency: 'idempotent',
    risk: 'low',
    sandbox: null
  }]);
  registry.requireAuthorization().seal();
  await assert.rejects(() => registry.execute('fixture.read', {}), {
    code: 'TOOL_EXECUTION_AUTHORIZATION_REQUIRED'
  });
  assert.equal(executions(), 0);
  const context = { agentId: 'fixture-agent', executionId: 'fixture-exec', step: 1, planRevision: 1 };
  registry.authorizeExecutionContext(context, { allowed: true, capability: 'workspace.read', risk: 'low' },
    { tool: 'fixture.read', ...context });
  assert.deepEqual(await registry.execute('fixture.read', { value: 7 }, context),
    { input: { value: 7 }, executed: true });
  assert.equal(executions(), 1);
  assert.throws(() => registry.register({ name: 'fixture.other', execute() {} }), {
    code: 'TOOL_REGISTRY_SEALED'
  });
});

test('AgentLoop still dispatches an authorized synthetic tool through the real registry', async () => {
  const AgentLoop = require('../../../../src/core/execution/agent-loop');
  const ExecutionContext = require('../../../../src/core/execution/execution-context');
  const { registry, executions } = fixture();
  const authorizationCalls = [];
  const loop = new AgentLoop({
    toolRegistry: registry,
    authorizationService: {
      async assertAuthorized(tool, context) {
        authorizationCalls.push({ tool, context });
        return { allowed: true, capability: 'workspace.read', risk: 'low', requiresApproval: false };
      }
    }
  });
  registry.seal();
  const context = new ExecutionContext({
    requestId: 'fixture-request', input: 'fixture', tenantId: 'fixture-tenant'
  });
  context.start();
  const result = await loop.run({
    plan: {
      agentId: 'fixture-agent',
      steps: [{ step: 1, tool: 'fixture.read', agentId: 'fixture-agent', input: { value: 9 } }]
    },
    context,
    runtimeContext: { tenantId: 'fixture-tenant', agentId: 'fixture-agent' }
  });
  assert.equal(result.status, 'done');
  assert.equal(authorizationCalls.length, 1);
  assert.equal(authorizationCalls[0].tool, 'fixture.read');
  assert.equal(executions(), 1);
  await assert.rejects(() => registry.execute('fixture.read', {}), {
    code: 'TOOL_EXECUTION_AUTHORIZATION_REQUIRED'
  });
  assert.equal(executions(), 1);
});
