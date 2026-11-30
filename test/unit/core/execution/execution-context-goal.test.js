const test = require('node:test');
const assert = require('node:assert/strict');

const ExecutionContext = require('../../../../src/core/execution/execution-context');
const Goal = require('../../../../src/core/goal/goal.entity');

test('ExecutionContext owns a first-class Goal and mirrors terminal lifecycle', () => {
  const context = new ExecutionContext({
    requestId: 'goal-context-1',
    input: 'save a user fact',
    executionId: 'execution-goal-1'
  });

  assert.equal(context.goalId, context.goal.id);
  assert.equal(context.goal.status, Goal.STATUS.CREATED);

  context.start();
  assert.equal(context.goal.status, Goal.STATUS.RUNNING);

  context.complete();
  assert.equal(context.goal.status, Goal.STATUS.COMPLETED);

  const snapshot = context.snapshot();
  assert.equal(snapshot.goal.id, context.goalId);
  assert.equal(snapshot.goal.status, Goal.STATUS.COMPLETED);
  assert.ok(snapshot.events.some(event => event.type === 'goal.started'));
  assert.ok(snapshot.events.some(event => event.type === 'goal.completed'));
});

test('ExecutionContext restore preserves Goal lifecycle', () => {
  const context = new ExecutionContext({
    requestId: 'goal-context-2',
    input: 'remember this',
    executionId: 'execution-goal-2'
  });
  context.start();
  context.complete();

  const restored = ExecutionContext.restore(context.snapshot());

  assert.equal(restored.goal.id, context.goal.id);
  assert.equal(restored.goal.status, Goal.STATUS.COMPLETED);
  assert.equal(restored.goal.executionId, context.executionId);
});


test('ExecutionContext records and restores the existing approval identity fields through the event policy', () => {
  const context = new ExecutionContext({
    requestId: 'request-event-policy',
    input: 'resume this request',
    tenantId: 'tenant-a'
  });
  context.record('approval.challenge.requested', {
    executionId: context.executionId,
    step: 2,
    planRevision: 4,
    operationId: 'operation-a',
    tenantId: 'tenant-a',
    tool: 'project.execute_change',
    capability: 'workspace.write',
    summaryKind: 'file_changes',
    changeCount: 1,
    unapproved: 'drop'
  });

  const restored = ExecutionContext.restore(context.snapshot());
  assert.deepEqual(restored.events[0].data, {
    executionId: context.executionId,
    step: 2,
    planRevision: 4,
    operationId: 'operation-a',
    tenantId: 'tenant-a',
    tool: 'project.execute_change',
    capability: 'workspace.write',
    summaryKind: 'file_changes',
    changeCount: 1
  });
});

test('ExecutionContext restore sanitizes persisted plan events without changing execution state', () => {
  const context = new ExecutionContext({
    requestId: 'request-legacy-event',
    input: 'resume this request',
    tenantId: 'tenant-a'
  });
  const snapshot = context.snapshot();
  snapshot.events = [{
    id: 'legacy-plan-event',
    executionId: context.executionId,
    type: 'plan.created',
    timestamp: '2026-11-30T12:00:00.000Z',
    data: {
      input: 'raw user input',
      plan: {
        intent: 'workspace.read',
        input: 'raw tool input',
        steps: [{ step: 1, tool: 'workspace.read', input: 'raw arguments', dependsOn: null }]
      },
      agentId: 'PROJECT_BUILDER_AGENT',
      tenantId: 'tenant-a'
    }
  }];

  const restored = ExecutionContext.restore(snapshot);
  assert.equal(restored.events[0].data.input, null);
  assert.equal(restored.events[0].data.plan.input, null);
  assert.equal(restored.events[0].data.plan.steps[0].input, null);
  assert.equal(restored.events[0].data.tenantId, 'tenant-a');
  assert.equal(restored.status, snapshot.status);
});
