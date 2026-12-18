const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createPersistencePrincipal } = require('../../../../src/core/security/persistence-principal');
const EventRepository = require('../../../../src/infrastructure/persistence/json/event.repository');

const persistencePrincipal = createPersistencePrincipal({
  tenantId: 'local', userId: 'local', role: 'owner', sessionId: 'mission-sink-owner'
});
const scope = { tenantId: 'local', persistencePrincipal };
const WorkflowRepository = require('../../../../src/infrastructure/persistence/json/workflow.repository');
const WorkflowDefinition = require('../../../../src/core/workflow/workflow-definition');
const WorkflowInstance = require('../../../../src/core/workflow/workflow-instance');
const DurableMissionEventSink = require('../../../../src/core/workflow/durable-mission-event-sink');

function instance() {
  return new WorkflowInstance({
    workflowId: 'step-37-mission',
    tenantId: 'local',
    definition: new WorkflowDefinition({
      id: 'step-37',
      version: 1,
      name: 'Step 37',
      steps: [{ id: 'work', tool: 'work' }]
    })
  });
}

test('canonical event sink persists event before snapshot projection', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-step37-'));
  const events = new EventRepository(path.join(dir, 'events.json'));
  const workflows = new WorkflowRepository(path.join(dir, 'workflows.json'));
  const sink = new DurableMissionEventSink({ eventRepository: events, workflowRepository: workflows });

  const mission = instance();
  await sink.recordCreated(mission, scope);
  await sink.recordState(mission, 'CREATED', 'QUEUED', scope);

  await assert.rejects(
    () => sink.reconstruct(mission.workflowId),
    { code: 'PERSISTENCE_PRINCIPAL_REQUIRED' }
  );
  const anotherOwner = createPersistencePrincipal({
    tenantId: 'local', userId: 'different-owner', role: 'owner', sessionId: 'mission-sink-other-owner'
  });
  await assert.rejects(
    () => sink.recordState(mission, 'QUEUED', 'RUNNING', { persistencePrincipal: anotherOwner }),
    { code: 'PERSISTENCE_USER_MISMATCH' }
  );
  assert.equal(await sink.reconstruct(mission.workflowId, 'local', { persistencePrincipal: anotherOwner }), null);
  const stored = events.findByAggregateId(mission.workflowId, scope);
  assert.deepEqual(stored.map(e => [e.sequence, e.type]), [
    [1, 'workflow.created'],
    [2, 'workflow.state.changed']
  ]);
  assert.equal(workflows.findById(mission.workflowId).state, 'CREATED');

  workflows.save(mission);
  const restored = await sink.reconstruct(mission.workflowId, 'local', scope);
  assert.equal(restored.state, 'QUEUED');

  fs.rmSync(dir, { recursive: true, force: true });
});

test('event survives crash between event append and workflow snapshot persistence', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-step37-crash-'));
  const events = new EventRepository(path.join(dir, 'events.json'));
  const failingWorkflowRepository = { save() { throw Object.assign(new Error('simulated crash'), { code: 'SIMULATED_CRASH' }); } };
  const sink = new DurableMissionEventSink({ eventRepository: events, workflowRepository: failingWorkflowRepository });

  const mission = instance();
  await sink.recordCreated(mission, scope);
  await assert.rejects(
    () => sink.recordState(mission, 'CREATED', 'QUEUED', scope),
    error => error.code === 'SIMULATED_CRASH' && error.missionEventSequence === 2
  );

  const restored = await sink.reconstruct(mission.workflowId, 'local', scope);
  assert.equal(restored.state, 'QUEUED');
  assert.equal(restored.metadata.projection.lastSequence, 2);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('event persistence failure is classified as a mission durability failure', async () => {
  const sink = new DurableMissionEventSink({
    eventRepository: { appendMissionEvent() { throw new Error('disk unavailable'); } }
  });
  const mission = instance();
  await assert.rejects(
    () => sink.recordCreated(mission),
    error => error.code === 'MISSION_EVENT_PERSISTENCE_FAILED'
  );
});


test('async event append completes before the lease-scoped workflow snapshot write', async () => {
  const order = [];
  const workerPrincipal = { tenantId: 'local', workerId: 'worker-a', sessionId: 'session-a' };
  const sink = new DurableMissionEventSink({
    eventRepository: {
      async appendMissionEvent(event) {
        await Promise.resolve();
        order.push('event');
        return { ...event, sequence: 1 };
      }
    },
    workflowRepository: {
      async save(_instance, _tenantId, options) {
        assert.equal(options.workerPrincipal, workerPrincipal);
        order.push('snapshot');
      }
    }
  });
  const mission = instance();
  await sink.recordWorkerEvent(mission, {
    type: 'workflow.state.changed',
    timestamp: '2026-11-09T10:00:00.000Z',
    payload: { from: 'QUEUED', to: 'RUNNING' },
    workerPrincipal
  });
  assert.deepEqual(order, ['event', 'snapshot']);
});


test('worker mission events preserve their stable identity and lease principal', async () => {
  const workerPrincipal = { tenantId: 'tenant-a', workerId: 'worker-a', sessionId: 'session-a' };
  const event = {
    eventId: 'worker-event-stable-1',
    type: 'workflow.state.changed',
    timestamp: '2026-11-09T11:00:00.000Z',
    payload: { from: 'QUEUED', to: 'RUNNING' },
    workerPrincipal
  };
  let persistedEvent;
  let persistedOptions;
  const sink = new DurableMissionEventSink({
    eventRepository: {
      async appendMissionEvent(value, options) {
        persistedEvent = value;
        persistedOptions = options;
        return { ...value, sequence: 1 };
      }
    }
  });
  await sink.recordWorkerEvent(instance(), event);
  assert.equal(persistedEvent.id, event.eventId);
  assert.equal(persistedEvent.timestamp, event.timestamp);
  assert.strictEqual(persistedOptions.workerPrincipal, workerPrincipal);
  assert.equal(persistedOptions.tenantId, 'local');
});


test('owner authority is propagated through durable event append and workflow snapshot persistence', async () => {
  const principal = createPersistencePrincipal({
    tenantId: 'tenant-a', userId: 'owner-a', role: 'owner', sessionId: 'session-a'
  });
  const calls = [];
  const sink = new DurableMissionEventSink({
    eventRepository: {
      async appendMissionEvent(event, options) {
        calls.push({ kind: 'event', principal: options.persistencePrincipal });
        return { ...event, sequence: 1 };
      }
    },
    workflowRepository: {
      async save(_instance, tenantId, options) {
        calls.push({ kind: 'snapshot', tenantId, principal: options.persistencePrincipal });
      }
    },
    tenantId: 'tenant-a'
  });
  const mission = instance();
  mission.tenantId = 'tenant-a';
  mission.userId = 'owner-a';
  await sink.recordSnapshot(mission, 'approval_resolution', { persistencePrincipal: principal });
  assert.deepEqual(calls.map(call => call.kind), ['event', 'snapshot']);
  assert.strictEqual(calls[0].principal, principal);
  assert.strictEqual(calls[1].principal, principal);
  assert.equal(calls[1].tenantId, 'tenant-a');
});


test('durable mission event creation applies the shared policy before SQLite or PostgreSQL persistence', async () => {
  const persisted = [];
  const sink = new DurableMissionEventSink({
    eventRepository: {
      async appendMissionEvent(event) {
        persisted.push(event);
        return { ...event, sequence: persisted.length };
      }
    }
  });
  const mission = instance();

  await sink.recordCreated(mission);
  await sink.recordWorkerEvent(mission, {
    type: 'workflow.step.started',
    payload: {
      workflowId: mission.workflowId,
      leaseId: 'lease-a',
      stepId: 'work',
      attempt: 1,
      secret: 'drop'
    }
  });

  const created = persisted[0];
  assert.equal(created.type, 'workflow.created');
  assert.deepEqual(Object.keys(created.data).sort(), [
    'createdAt', 'definition', 'input', 'metadata', 'tenantId',
    'userId', 'workflowId', 'workspaceId'
  ].sort());
  assert.equal(created.data.workflowId, mission.workflowId);
  assert.ok(created.data.definition);
  assert.ok(created.data.input);

  const running = persisted[1];
  assert.equal(running.type, 'workflow.step.running');
  assert.equal(running.data.workflowId, mission.workflowId);
  assert.equal(running.data.stepId, 'work');
  assert.equal(running.data.tenantId, 'local');
  assert.equal(Object.hasOwn(running.data, 'secret'), false);
});

test('reconciliation events omit duplicate input and redact errors while replay retains the mission input', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-minimized-mission-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const events = new EventRepository(path.join(dir, 'events.json'));
  const sink = new DurableMissionEventSink({ eventRepository: events });
  const mission = instance();
  mission.input = { text: 'input needed to resume' };
  await sink.recordCreated(mission, scope);
  mission.transition('QUEUED');
  mission.transition('RUNNING');
  mission.markStepRunning('work');
  mission.markStepFailed('work', Object.assign(new Error('private tool payload'), { code: 'TOOL_TIMEOUT' }));
  await sink.recordSnapshot(mission, 'workflow_reconciliation', scope);

  const [created, replacement] = events.findByAggregateId(mission.workflowId, scope);
  assert.deepEqual(created.data.input, mission.input);
  assert.equal(Object.hasOwn(replacement.data.snapshot, 'input'), false);
  assert.doesNotMatch(JSON.stringify(replacement.data), /private tool payload/);

  const restored = await sink.reconstruct(mission.workflowId, mission.tenantId, scope);
  assert.deepEqual(restored.input, mission.input);
  assert.equal(restored.userId, persistencePrincipal.userId);
  assert.equal(restored.steps.work.error.code, 'TOOL_TIMEOUT');
  assert.equal(restored.steps.work.error.message, '[redacted]');
});
