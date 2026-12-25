const test = require('node:test');
const assert = require('node:assert/strict');
const WorkflowDefinition = require('../../../../src/core/workflow/workflow-definition');
const WorkflowInstance = require('../../../../src/core/workflow/workflow-instance');
const MissionEventProjection = require('../../../../src/core/workflow/mission-event-projection');
const MissionEventRecovery = require('../../../../src/core/workflow/mission-event-recovery');
const { applyEventDataPolicy } = require('../../../../src/core/security/event-data-policy');

function definition() {
  return new WorkflowDefinition({
    id: 'mission-projection-v1',
    version: 1,
    name: 'Projection Mission',
    steps: [
      { id: 'prepare', tool: 'prepare' },
      { id: 'finish', tool: 'finish', dependsOn: ['prepare'] }
    ]
  });
}

function stream() {
  const d = definition().toJSON();
  return [
    { id: 'e1', aggregateId: 'wf-36', sequence: 1, type: 'workflow.created', timestamp: '2026-10-08T10:00:00.000Z', data: { workflowId: 'wf-36', tenantId: 'local', definition: d } },
    { id: 'e2', aggregateId: 'wf-36', sequence: 2, type: 'workflow.state.changed', timestamp: '2026-10-08T10:00:01.000Z', data: { to: 'QUEUED' } },
    { id: 'e3', aggregateId: 'wf-36', sequence: 3, type: 'workflow.state.changed', timestamp: '2026-10-08T10:00:02.000Z', data: { to: 'RUNNING' } },
    { id: 'e4', aggregateId: 'wf-36', sequence: 4, type: 'workflow.step.running', timestamp: '2026-10-08T10:00:03.000Z', data: { stepId: 'prepare' } },
    { id: 'e5', aggregateId: 'wf-36', sequence: 5, type: 'workflow.step.completed', timestamp: '2026-10-08T10:00:04.000Z', data: { stepId: 'prepare', result: { ok: true } } },
    { id: 'e6', aggregateId: 'wf-36', sequence: 6, type: 'workflow.checkpoint.saved', timestamp: '2026-10-08T10:00:05.000Z', data: { revision: 6 } }
  ];
}

test('rebuild reconstructs mission state after restart', () => {
  const projection = new MissionEventProjection();
  const restored = projection.rebuild(stream());
  assert.equal(restored.workflowId, 'wf-36');
  assert.equal(restored.state, 'RUNNING');
  assert.equal(restored.steps.prepare.state, 'COMPLETED');
  assert.deepEqual(restored.steps.prepare.result, { ok: true });
  assert.equal(restored.checkpoint.revision, 6);
  assert.equal(restored.metadata.projection.lastSequence, 6);
});

test('duplicate event ids are idempotent during replay', () => {
  const events = stream();
  events.splice(5, 0, { ...events[4] });
  const restored = new MissionEventProjection().rebuild(events);
  assert.equal(restored.steps.prepare.state, 'COMPLETED');
});

test('out-of-order or missing sequence is rejected', () => {
  const events = stream();
  events[4] = { ...events[4], sequence: 7 };
  assert.throws(
    () => new MissionEventProjection().rebuild(events),
    error => error.code === 'MISSION_EVENT_SEQUENCE_GAP'
  );
});

test('invalid transition is rejected during reconstruction', () => {
  const events = stream();
  events[2] = { ...events[2], data: { to: 'COMPLETED' } };
  assert.throws(
    () => new MissionEventProjection().rebuild(events),
    error => error.code === 'WORKFLOW_INVALID_TRANSITION'
  );
});

test('checkpoint regression is rejected', () => {
  const events = stream();
  events.push({
    id: 'e7',
    aggregateId: 'wf-36',
    sequence: 7,
    type: 'workflow.checkpoint.saved',
    timestamp: '2026-10-08T10:00:06.000Z',
    data: { revision: 4 }
  });
  assert.throws(
    () => new MissionEventProjection().rebuild(events),
    error => error.code === 'MISSION_CHECKPOINT_MISMATCH'
  );
});

test('terminal replay remains terminal and rejects later mutation', () => {
  const events = stream();
  events.push(
    { id: 'e7', aggregateId: 'wf-36', sequence: 7, type: 'workflow.state.changed', timestamp: '2026-10-08T10:00:06.000Z', data: { to: 'COMPLETED' } },
    { id: 'e8', aggregateId: 'wf-36', sequence: 8, type: 'workflow.state.changed', timestamp: '2026-10-08T10:00:07.000Z', data: { to: 'RUNNING' } }
  );
  assert.throws(
    () => new MissionEventProjection().rebuild(events),
    error => error.code === 'WORKFLOW_INVALID_TRANSITION' || error.code === 'WORKFLOW_STEP_NOT_FOUND'
  );
});

test('projection round trip preserves compensation and recovery evidence', () => {
  const events = stream();
  events.push(
    { id: 'e7', aggregateId: 'wf-36', sequence: 7, type: 'workflow.compensation.started', timestamp: '2026-10-08T10:00:06.000Z', data: {} },
    { id: 'e8', aggregateId: 'wf-36', sequence: 8, type: 'workflow.compensation.action', timestamp: '2026-10-08T10:00:07.000Z', data: { action: { id: 'undo-prepare', stepId: 'prepare' } } },
    { id: 'e9', aggregateId: 'wf-36', sequence: 9, type: 'workflow.compensation.completed', timestamp: '2026-10-08T10:00:08.000Z', data: { actionId: 'undo-prepare' } }
  );
  const restored = new MissionEventProjection().rebuild(events);
  assert.equal(restored.compensation.state, 'COMPLETED');
  assert.deepEqual(restored.compensation.completed, ['undo-prepare']);
});


test('approval-required event reconstructs a durable waiting state and approval identity', () => {
  const events = stream().slice(0, 4);
  events.push(
    {
      id: 'approval-required',
      aggregateId: 'wf-36',
      sequence: 5,
      type: 'workflow.approval.required',
      timestamp: '2026-10-08T10:00:04.000Z',
      data: { stepId: 'prepare', executionId: 'exec-approval-1', approvalId: 'approval-1' }
    },
    {
      id: 'approval-waiting',
      aggregateId: 'wf-36',
      sequence: 6,
      type: 'workflow.state.changed',
      timestamp: '2026-10-08T10:00:05.000Z',
      data: { to: 'WAITING' }
    }
  );
  const restored = new MissionEventProjection().rebuild(events);
  assert.equal(restored.state, 'WAITING');
  assert.equal(restored.steps.prepare.state, 'PENDING');
  assert.equal(restored.metadata.approvalBlocked, true);
  assert.equal(restored.metadata.approvalExecutionId, 'exec-approval-1');
  assert.equal(restored.metadata.approvalId, 'approval-1');
});


test('snapshot replacement event reconstructs owner-authorized approval resolution', () => {
  const events = stream();
  const snapshot = new MissionEventProjection().rebuild(events).toJSON();
  snapshot.state = 'COMPLETED';
  snapshot.metadata = {
    ...snapshot.metadata,
    approvalBlocked: false,
    approvalDecisionStatus: 'approved',
    approvalResolvedAt: '2026-10-08T10:00:06.000Z'
  };
  events.push({
    id: 'approval-resolution-snapshot',
    aggregateId: 'wf-36',
    sequence: 7,
    type: 'workflow.snapshot.replaced',
    timestamp: '2026-10-08T10:00:06.000Z',
    data: { reason: 'approval_resolution', snapshot }
  });
  const restored = new MissionEventProjection().rebuild(events);
  assert.equal(restored.state, 'COMPLETED');
  assert.equal(restored.metadata.approvalBlocked, false);
  assert.equal(restored.metadata.approvalDecisionStatus, 'approved');
});

  
test('mission projection reconstructs workflow.created after the shared event policy', () => {
  const workflowDefinition = definition();
  const data = applyEventDataPolicy('workflow.created', {
    workflowId: 'workflow-policy',
    tenantId: 'tenant-policy',
    userId: 'owner-policy',
    workspaceId: 'workspace-policy',
    createdAt: '2026-11-30T12:00:00.000Z',
    deadlineAt: '2026-11-30T13:00:00.000Z',
    metadata: { approvalBlocked: true, approvalId: 'approval-policy' },
    definition: workflowDefinition.toJSON(),
    input: { text: 'continue this approved task' }
  });
  const restored = new MissionEventProjection().rebuild([{
    id: 'event-policy-created',
    aggregateId: 'workflow-policy',
    sequence: 1,
    type: 'workflow.created',
    timestamp: '2026-11-30T12:00:00.000Z',
    data
  }]);

  assert.equal(restored.workflowId, 'workflow-policy');
  assert.equal(restored.tenantId, 'tenant-policy');
  assert.equal(restored.userId, 'owner-policy');
  assert.equal(restored.workspaceId, 'workspace-policy');
  assert.equal(restored.input.text, 'continue this approved task');
  assert.equal(restored.deadlineAt, '2026-11-30T13:00:00.000Z');
  assert.equal(restored.metadata.approvalBlocked, true);
  assert.equal(restored.metadata.approvalId, 'approval-policy');
});

test('legacy replacement input takes precedence over original workflow creation input', () => {
  const events = stream();
  events[0].data.input = { text: 'input from creation' };
  const projection = new MissionEventProjection();
  const snapshot = projection.rebuild(events).toJSON();
  snapshot.input = { text: 'different input recorded by an older Runtime' };
  events.push({
    id: 'old-replacement',
    aggregateId: 'wf-36',
    sequence: 7,
    type: 'workflow.snapshot.replaced',
    timestamp: '2026-10-08T10:00:06.000Z',
    data: { reason: 'workflow_reconciliation', snapshot }
  });

  assert.deepEqual(projection.rebuild(events).input, snapshot.input);
});

test('replay redacts legacy workflow.step.failed error messages and keeps allowlisted diagnostic codes', () => {
  const raw = 'legacy private failure detail';
  const legacyFailureStream = error => {
    const events = stream().slice(0, 4);
    events.push({
      id: 'legacy-step-failed',
      aggregateId: 'wf-36',
      sequence: 5,
      type: 'workflow.step.failed',
      timestamp: '2026-10-08T10:00:04.000Z',
      data: { workflowId: 'wf-36', stepId: 'prepare', error }
    });
    return events;
  };

  const allowed = new MissionEventProjection().rebuild(legacyFailureStream({ code: 'TOOL_TIMEOUT', message: raw }));
  assert.deepEqual(allowed.steps.prepare.error, { code: 'TOOL_TIMEOUT', message: '[redacted]' });
  assert.doesNotMatch(JSON.stringify(allowed.toJSON()), /legacy private failure detail/);

  const unknown = new MissionEventProjection().rebuild(legacyFailureStream({ code: 'PRIVATE_CODE', message: raw }));
  assert.deepEqual(unknown.steps.prepare.error, { code: 'WORKFLOW_STEP_FAILED', message: '[redacted]' });
  assert.doesNotMatch(JSON.stringify(unknown.toJSON()), /legacy private failure detail/);
});

test('reconciling a legacy step failure event repairs with a redacted error snapshot', async () => {
  const raw = 'legacy private failure detail';
  const events = stream().slice(0, 4);
  events.push({
    id: 'legacy-step-failed',
    aggregateId: 'wf-36',
    sequence: 5,
    type: 'workflow.step.failed',
    timestamp: '2026-10-08T10:00:04.000Z',
    data: { workflowId: 'wf-36', stepId: 'prepare', error: { code: 'TOOL_TIMEOUT', message: raw } }
  });
  const snapshot = new MissionEventProjection().rebuild(stream().slice(0, 3)).toJSON();
  snapshot.checkpoint = { revision: 1, lastSavedAt: '2026-10-08T10:00:02.000Z' };
  let stored = snapshot;
  const recovery = new MissionEventRecovery({
    eventRepository: { async findByAggregateId() { return events; } },
    workflowRepository: {
      async findById() { return structuredClone(stored); },
      async repair(instance) { stored = instance.toJSON(); }
    }
  });

  const result = await recovery.reconcile('wf-36', 'local');
  assert.equal(result.status, 'REPAIRED');
  assert.deepEqual(result.workflow.steps.prepare.error, { code: 'TOOL_TIMEOUT', message: '[redacted]' });
  assert.deepEqual(stored.steps.prepare.error, { code: 'TOOL_TIMEOUT', message: '[redacted]' });
  assert.doesNotMatch(JSON.stringify(stored), /legacy private failure detail/);
});
