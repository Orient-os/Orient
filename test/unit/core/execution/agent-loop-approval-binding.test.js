const test = require('node:test');
const assert = require('node:assert/strict');

const AgentLoop = require('../../../../src/core/execution/agent-loop');

test('AgentLoop sends canonical agent and operation identity into approval authorization', async () => {
  const authorizationContexts = [];
  const registry = {
    requireAuthorization() {},
    has(tool) { return tool === 'danger.write'; },
    get() { return { name: 'danger.write' }; },
    authorizeExecutionContext() {},
    async execute() { return { status: 'ok' }; }
  };

  const context = {
    executionId: 'exec-loop-binding',
    requestId: 'request-1',
    tenantId: 'tenant-a',
    input: { target: 'project' },
    status: 'RUNNING',
    currentStep: 0,
    steps: [],
    observations: [],
    record() {},
    setTool() {},
    startStep({ step, tool, planRevision, operationId }) {
      this.steps.push({ step, tool, planRevision, operationId, status: 'running' });
    },
    completeStep({ step, tool, result, planRevision }) {
      const current = this.steps.find(item => item.step === step);
      Object.assign(current, { tool, result, planRevision, status: 'completed' });
    },
    failStep() {},
    addObservation(value) { this.observations.push(value); }
  };

  const authorizationService = {
    approvalService: null,
    async assertAuthorized(tool, request) {
      authorizationContexts.push({ tool, ...request });
      return {
        allowed: true,
        tool,
        capability: 'external.write',
        risk: 'high',
        requiresApproval: false
      };
    }
  };

  const loop = new AgentLoop({
    toolRegistry: registry,
    authorizationService,
    maxSteps: 1
  });

  const result = await loop.run({
    plan: {
      agentId: 'PROJECT_BUILDER_AGENT',
      steps: [{
        step: 1,
        tool: 'danger.write',
        input: { target: 'project' },
        agentId: 'PROJECT_BUILDER_AGENT'
      }]
    },
    context,
    runtimeContext: { tenantId: 'tenant-a' }
  });

  assert.equal(result.status, 'done');
  assert.equal(authorizationContexts.length, 1);
  assert.equal(authorizationContexts[0].agentId, 'PROJECT_BUILDER_AGENT');
  assert.match(authorizationContexts[0].operationId, /^[a-f0-9]{64}$/);
  assert.equal(
    authorizationContexts[0].operationId,
    context.steps[0].operationId
  );
});


test('AgentLoop fails closed when a persisted running step has no idempotency record', async () => {
  let authorizationCalls = 0;
  let toolCalls = 0;
  const registry = {
    requireAuthorization() {},
    has(tool) { return tool === 'danger.write'; },
    get() { return { name: 'danger.write' }; },
    authorizeExecutionContext() {},
    async execute() { toolCalls += 1; return { status: 'unexpected' }; }
  };

  const context = {
    executionId: 'exec-missing-idempotency',
    requestId: 'request-recovery',
    tenantId: 'tenant-a',
    input: { target: 'project' },
    status: 'RUNNING',
    currentStep: 1,
    steps: [{
      step: 1,
      tool: 'danger.write',
      planRevision: 1,
      status: 'running'
    }],
    observations: [],
    record() {},
    setTool() {},
    startStep({ step, tool, planRevision, operationId }) {
      this.steps.push({ step, tool, planRevision, operationId, status: 'running' });
    },
    completeStep() {},
    failStep() {},
    addObservation(value) { this.observations.push(value); }
  };

  const authorizationService = {
    approvalService: null,
    async assertAuthorized() {
      authorizationCalls += 1;
      return {
        allowed: true,
        capability: 'external.write',
        risk: 'high',
        requiresApproval: false
      };
    }
  };

  const loop = new AgentLoop({
    toolRegistry: registry,
    authorizationService,
    maxSteps: 1
  });

  await assert.rejects(
    loop.run({
      plan: {
        agentId: 'PROJECT_BUILDER_AGENT',
        steps: [{
          step: 1,
          tool: 'danger.write',
          input: { target: 'project' },
          agentId: 'PROJECT_BUILDER_AGENT'
        }]
      },
      context,
      runtimeContext: { tenantId: 'tenant-a' }
    }),
    error => error.code === 'IDEMPOTENCY_RECOVERY_RECORD_MISSING'
  );

  assert.equal(authorizationCalls, 0);
  assert.equal(toolCalls, 0);
});


test('AgentLoop persists the running step and idempotency reservation before consuming approval', async () => {
  const order = [];
  const registry = {
    requireAuthorization() {},
    has(tool) { return tool === 'danger.write'; },
    get() { return { name: 'danger.write' }; },
    authorizeExecutionContext() {},
    async execute() {
      order.push('tool');
      return { status: 'ok' };
    }
  };
  const context = {
    executionId: 'exec-approval-consumption-order',
    requestId: 'request-approval-consumption-order',
    tenantId: 'tenant-a',
    input: { target: 'project' },
    status: 'RUNNING',
    currentStep: 0,
    steps: [],
    observations: [],
    record() {},
    setTool() {},
    startStep({ step, tool, planRevision, operationId }) {
      this.steps.push({ step, tool, planRevision, operationId, status: 'running' });
    },
    completeStep({ step, tool, result, planRevision }) {
      const current = this.steps.find(item => item.step === step);
      Object.assign(current, { tool, result, planRevision, status: 'completed' });
    },
    failStep() {},
    addObservation(value) { this.observations.push(value); }
  };
  const authorizationService = {
    approvalService: {
      async consume(approvalId, tenantId) {
        assert.equal(approvalId, 'approval-consumption-order');
        assert.equal(tenantId, 'tenant-a');
        order.push('consume');
        return true;
      }
    },
    async assertAuthorized(tool, request) {
      assert.equal(tool, 'danger.write');
      assert.equal(request.approval.approvalId, 'approval-consumption-order');
      return {
        allowed: true,
        tool,
        capability: 'external.write',
        risk: 'high',
        requiresApproval: true,
        approval: request.approval
      };
    }
  };
  const loop = new AgentLoop({ toolRegistry: registry, authorizationService, maxSteps: 1 });

  const result = await loop.run({
    plan: {
      agentId: 'PROJECT_BUILDER_AGENT',
      steps: [{ step: 1, tool: 'danger.write', input: { target: 'project' }, agentId: 'PROJECT_BUILDER_AGENT' }]
    },
    context,
    runtimeContext: {
      tenantId: 'tenant-a',
      approval: { approvalId: 'approval-consumption-order' },
      async onCheckpoint(checkpoint) {
        if (checkpoint.reason === 'step_started') {
          assert.equal(context.steps[0].status, 'running');
          order.push('checkpoint');
        }
      }
    }
  });

  assert.equal(result.status, 'done');
  assert.deepEqual(order, ['checkpoint', 'consume', 'tool']);
});


test('AgentLoop persists the running step and idempotency reservation before consuming approval', async () => {
  const order = [];
  const registry = {
    requireAuthorization() {},
    has(tool) { return tool === 'danger.write'; },
    get() { return { name: 'danger.write' }; },
    authorizeExecutionContext() {},
    async execute() {
      order.push('tool');
      return { status: 'ok' };
    }
  };
  const context = {
    executionId: 'exec-approval-consumption-order',
    requestId: 'request-approval-consumption-order',
    tenantId: 'tenant-a',
    input: { target: 'project' },
    status: 'RUNNING',
    currentStep: 0,
    steps: [],
    observations: [],
    record() {},
    setTool() {},
    startStep({ step, tool, planRevision, operationId }) {
      this.steps.push({ step, tool, planRevision, operationId, status: 'running' });
    },
    completeStep({ step, tool, result, planRevision }) {
      const current = this.steps.find(item => item.step === step);
      Object.assign(current, { tool, result, planRevision, status: 'completed' });
    },
    failStep() {},
    addObservation(value) { this.observations.push(value); }
  };
  const authorizationService = {
    approvalService: {
      async consume(approvalId, tenantId) {
        assert.equal(approvalId, 'approval-consumption-order');
        assert.equal(tenantId, 'tenant-a');
        order.push('consume');
        return true;
      }
    },
    async assertAuthorized(tool, request) {
      assert.equal(tool, 'danger.write');
      assert.equal(request.approval.approvalId, 'approval-consumption-order');
      return {
        allowed: true,
        tool,
        capability: 'external.write',
        risk: 'high',
        requiresApproval: true,
        approval: request.approval
      };
    }
  };
  const loop = new AgentLoop({ toolRegistry: registry, authorizationService, maxSteps: 1 });

  const result = await loop.run({
    plan: {
      agentId: 'PROJECT_BUILDER_AGENT',
      steps: [{ step: 1, tool: 'danger.write', input: { target: 'project' }, agentId: 'PROJECT_BUILDER_AGENT' }]
    },
    context,
    runtimeContext: {
      tenantId: 'tenant-a',
      approval: { approvalId: 'approval-consumption-order' },
      async onCheckpoint(checkpoint) {
        assert.equal(checkpoint.reason, 'step_started');
        assert.equal(context.steps[0].status, 'running');
        order.push('checkpoint');
      }
    }
  });

  assert.equal(result.status, 'done');
  assert.deepEqual(order, ['checkpoint', 'consume', 'tool']);
});
