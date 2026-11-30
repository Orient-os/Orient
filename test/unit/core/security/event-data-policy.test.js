'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const AgentEvent = require('../../../../src/core/agent/observation/agent-event');
const AgentEventStore = require('../../../../src/core/agent/observation/agent-event-store');
const { applyEventDataPolicy } = require('../../../../src/core/security/event-data-policy');

test('plan.created keeps its real contract while removing raw input and plan arguments', () => {
  const event = new AgentEvent({
    type: 'plan.created',
    executionId: 'execution-a',
    data: {
      input: 'private request text',
      plan: {
        intent: 'workspace.read',
        tool: 'workspace.read',
        input: { path: 'private/path' },
        confidence: 0.9,
        reason: 'matched rule',
        agentId: 'PROJECT_BUILDER_AGENT',
        steps: [{
          step: 1,
          tool: 'workspace.read',
          input: { path: 'private/path', token: 'secret' },
          dependsOn: null,
          capability: 'workspace.read',
          extra: 'drop'
        }],
        extra: 'drop'
      },
      agentId: 'PROJECT_BUILDER_AGENT',
      validation: {
        valid: true,
        steps: 1
      },
      routing: { locality: 'local', providerId: 'local-provider' },
      replan: true,
      step: 2,
      planRevision: 3,
      operationId: 'operation-a',
      tenantId: 'tenant-a',
      secret: 'drop'
    }
  });

  assert.equal(event.data.input, null);
  assert.deepEqual(event.data.plan, {
    intent: 'workspace.read',
    tool: 'workspace.read',
    input: null,
    confidence: 0.9,
    reason: 'matched rule',
    agentId: 'PROJECT_BUILDER_AGENT',
    steps: [{
      step: 1,
      tool: 'workspace.read',
      input: null,
      dependsOn: null,
      capability: 'workspace.read'
    }]
  });
  assert.deepEqual(event.data.validation, {
    valid: true,
    steps: 1
  });
  assert.deepEqual(event.data.routing, { locality: 'local', providerId: 'local-provider' });
  assert.equal(event.data.agentId, 'PROJECT_BUILDER_AGENT');
  assert.equal(event.data.replan, true);
  assert.equal(event.data.step, 2);
  assert.equal(event.data.planRevision, 3);
  assert.equal(event.data.operationId, 'operation-a');
  assert.equal(event.data.tenantId, 'tenant-a');
  assert.equal(Object.hasOwn(event.data, 'secret'), false);
});

test('decision.created preserves evaluation and decision as emitted by AgentOrchestrator', () => {
  const evaluation = {
    outcome: 'replan',
    goalProgress: 0.5,
    confidence: 0.8,
    reason: 'needs another plan',
    blockers: ['missing_evidence'],
    recommendations: ['replan'],
    nextAction: 'replan',
    nextInput: 'continue with the approved task'
  };
  const decision = {
    action: 'replan',
    reason: 'needs another plan',
    confidence: 0.8,
    target: null,
    metadata: { source: 'decision-engine' }
  };
  const event = new AgentEvent({
    type: 'decision.created',
    data: { evaluation, decision, tenantId: 'tenant-a', secret: 'drop' }
  });

  assert.deepEqual(event.data.evaluation, evaluation);
  assert.deepEqual(event.data.decision, decision);
  assert.equal(event.data.tenantId, 'tenant-a');
  assert.equal(Object.hasOwn(event.data, 'secret'), false);
});

test('recovery.started redacts only error.message and preserves the actual recovery contract', () => {
  const event = new AgentEvent({
    type: 'recovery.started',
    data: {
      error: { name: 'Error', message: 'raw secret-bearing failure', code: 'TOOL_FAILED' },
      recovery: {
        action: 'retry',
        reason: 'temporary failure',
        target: null,
        metadata: { retryable: true }
      },
      tenantId: 'tenant-a',
      secret: 'drop'
    }
  });

  assert.deepEqual(event.data.error, {
    name: 'Error',
    message: '[redacted]',
    code: 'TOOL_FAILED'
  });
  assert.deepEqual(event.data.recovery, {
    action: 'retry',
    reason: 'temporary failure',
    target: null,
    metadata: { retryable: true }
  });
  assert.equal(event.data.tenantId, 'tenant-a');
  assert.equal(Object.hasOwn(event.data, 'secret'), false);
});

test('workflow.created preserves every field consumed by mission reconstruction', () => {
  const data = {
    workflowId: 'workflow-a',
    tenantId: 'tenant-a',
    userId: 'owner-a',
    workspaceId: 'workspace-a',
    createdAt: '2026-11-30T12:00:00.000Z',
    deadlineAt: '2026-11-30T13:00:00.000Z',
    metadata: { approvalBlocked: true, approvalId: 'approval-a' },
    definition: { id: 'definition-a', version: 1, steps: [{ id: 'work' }] },
    input: { text: 'resume this task' },
    unknown: 'drop'
  };
  const result = applyEventDataPolicy('workflow.created', data);

  assert.deepEqual(result, {
    workflowId: data.workflowId,
    tenantId: data.tenantId,
    userId: data.userId,
    workspaceId: data.workspaceId,
    createdAt: data.createdAt,
    deadlineAt: data.deadlineAt,
    metadata: data.metadata,
    definition: data.definition,
    input: data.input
  });
});

test('AgentEventStore applies the same per-type policy and keeps tenant filtering identity', () => {
  const store = new AgentEventStore();
  store.append({
    id: 'memory-a',
    type: 'memory.created',
    executionId: 'execution-a',
    data: { tenantId: 'tenant-a', memoryId: 'memory-a', secret: 'drop' }
  });

  const stored = store.list({ tenantId: 'tenant-a', type: 'memory.created' })[0];
  assert.equal(stored.data.tenantId, 'tenant-a');
  assert.equal(stored.data.memoryId, 'memory-a');
  assert.equal(Object.hasOwn(stored.data, 'secret'), false);
});


test('RetryExecutor event types have explicit field allowlists and retain step identity', () => {
  const cases = [
    ['execution.circuit.checked', { state: 'CLOSED', failures: 0 }],
    ['execution.circuit.blocked', { code: 'CIRCUIT_OPEN', reason: 'cooldown' }],
    ['execution.circuit.closed', {}],
    ['execution.circuit.failure', { failureClass: 'transient', state: 'OPEN', failures: 3 }],
    ['execution.attempt.started', { attempt: 1, maxAttempts: 2 }],
    ['execution.attempt.completed', { attempt: 1 }],
    ['execution.retry.evaluated', {
      attempt: 1, allowed: true, reason: 'transient', failureClass: 'transient',
      nextAttempt: 2, maxAttempts: 2
    }],
    ['execution.retry.scheduled', {
      failedAttempt: 1, nextAttempt: 2, maxAttempts: 2,
      reason: 'transient', failureClass: 'transient'
    }]
  ];

  for (const [type, fields] of cases) {
    const data = {
      step: 3,
      planRevision: 7,
      operationId: 'operation-retry',
      tenantId: 'tenant-retry',
      tool: 'workspace.read',
      ...fields,
      unapproved: 'drop'
    };
    const result = applyEventDataPolicy(type, data);
    assert.equal(result.step, 3);
    assert.equal(result.planRevision, 7);
    assert.equal(result.operationId, 'operation-retry');
    assert.equal(result.tenantId, 'tenant-retry');
    assert.equal(result.tool, 'workspace.read');
    assert.equal(Object.hasOwn(result, 'unapproved'), false);
    for (const [key, value] of Object.entries(fields)) assert.deepEqual(result[key], value);
  }
});

test('unknown event types fail closed instead of storing arbitrary data', () => {
  assert.throws(
    () => applyEventDataPolicy('unknown.event', { tenantId: 'tenant-a', secret: 'value' }),
    error => error.code === 'EVENT_TYPE_UNSUPPORTED'
  );
});
