const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { projectProgress, ExecutionProgressHub } = require('../../../../src/core/execution/execution-progress');
const ExecutionPersistenceCoordinator = require('../../../../src/core/runtime/execution-persistence-coordinator');
const OrientRuntime = require('../../../../src/core/runtime/orient-runtime');

const allowedEvents = [
  ['execution.step.started', 'running'],
  ['execution.step.completed', 'completed'],
  ['execution.step.failed', 'failed'],
  ['execution.retry.scheduled', 'retrying'],
  ['approval.challenge.persisted', 'waiting_approval'],
  ['execution.cancelled', 'cancelled']
];

test('projects every allowlisted event into a fixed safe progress record', () => {
  for (const [type, phase] of allowedEvents) {
    const projected = projectProgress({ type, data: { step: 3, tool: 'workspace.read' } });
    assert.equal(projected.type, 'progress');
    assert.equal(projected.phase, phase);
    assert.equal(projected.step, 3);
    assert.ok(projected.text.includes('الخطوة 3') || !type.startsWith('execution.step.') && !type.startsWith('execution.retry.'));
    assert.equal(typeof projected.text, 'string');
    assert.ok(projected.text.length > 0);
  }
});

test('returns null for step and retry events without a positive integer step', () => {
  for (const type of ['execution.step.started', 'execution.step.completed', 'execution.step.failed', 'execution.retry.scheduled']) {
    assert.equal(projectProgress({ type, data: { tool: 'workspace.read' } }), null, `${type}: missing step`);
    for (const step of [0, -1, 1.5, '2', null, NaN, Infinity]) {
      assert.equal(projectProgress({ type, data: { step, tool: 'workspace.read' } }), null, `${type}: invalid step ${String(step)}`);
    }
  }
});

test('rejects unsafe integer step values for step progress events', () => {
  for (const type of ['execution.step.started', 'execution.step.completed', 'execution.step.failed', 'execution.retry.scheduled']) {
    assert.equal(projectProgress({ type, data: { step: Number.MAX_SAFE_INTEGER + 1 } }), null, type);
  }
});

test('rejects invalid present step metadata on cancellation and approval events', () => {
  for (const type of ['execution.cancelled', 'approval.challenge.persisted']) {
    for (const step of ['2', {}, NaN]) {
      assert.equal(projectProgress({ type, data: { step } }), null, `${type}: invalid step`);
    }
  }
  assert.equal(projectProgress({ type: 'execution.cancelled', data: { step: 2 } }).step, 2);
  assert.equal(projectProgress({ type: 'approval.challenge.persisted', data: { step: 2 } }).step, 2);
});

test('returns null for event types outside the exact allowlist', () => {
  for (const type of ['execution.failed', 'plan.created', 'recovery.started', 'goal.created', 'execution.started', 'observation.created', 'tool.selected']) {
    assert.equal(projectProgress({ type, data: { step: 1 } }), null, type);
  }
});

test('never copies attacker-controlled event strings into visible progress', () => {
  const secrets = ['SECRET_MESSAGE_1', 'SECRET_INPUT_2', 'SECRET_ERROR_3', 'SECRET_REASON_4', 'SECRET_RESULT_5', 'SECRET_API_KEY_6', 'X'.repeat(12000)];
  const projected = projectProgress({
    type: 'execution.step.failed',
    data: { step: 4, tool: 'workspace.read', message: secrets[0], input: secrets[1], error: secrets[2], reason: secrets[3], result: secrets[4], apiKey: secrets[5], extra: secrets[6], code: 'SECRET_CODE' }
  });
  const visible = JSON.stringify(projected);
  for (const secret of secrets) assert.equal(visible.includes(secret), false);
  assert.equal(visible.includes('SECRET_CODE'), false);
});

test('uses a generic label for unknown tools and rejects non-integer steps', () => {
  const unknown = projectProgress({ type: 'execution.step.started', data: { step: 2, tool: 'untrusted.tool.name' } });
  assert.equal(unknown.step, 2);
  assert.equal(unknown.text.includes('untrusted.tool.name'), false);
  assert.equal(projectProgress({ type: 'execution.step.started', data: { step: '2', tool: 'workspace.read' } }), null);
  assert.equal(projectProgress({ type: 'execution.step.completed', data: { step: 2.5, tool: 'workspace.read' } }), null);
});

test('failed progress contains no error code or message and completed can be projected independently', () => {
  const failed = projectProgress({ type: 'execution.step.failed', data: { step: 1, tool: 'project.audit', code: 'PRIVATE_CODE', message: 'PRIVATE_MESSAGE' } });
  assert.equal(JSON.stringify(failed).includes('PRIVATE_CODE'), false);
  assert.equal(JSON.stringify(failed).includes('PRIVATE_MESSAGE'), false);
  const completed = projectProgress({ type: 'execution.step.completed', data: { step: 7, tool: 'memory.search' } });
  assert.equal(completed.phase, 'completed');
  assert.equal(completed.step, 7);
  assert.ok(completed.text.includes('الخطوة 7'));
});

test('hub isolates tenant and execution channels and replays only the matching buffer', () => {
  const hub = new ExecutionProgressHub({ maxExecutions: 10, maxEventsPerExecution: 100 });
  const tenantA = [], tenantB = [], otherExecution = [];
  hub.publish({ tenantId: 'tenant-a', executionId: 'execution-1', events: [{ type: 'execution.step.started', data: { step: 1, tool: 'memory.search' } }] });
  hub.publish({ tenantId: 'tenant-b', executionId: 'execution-1', events: [{ type: 'execution.step.started', data: { step: 2, tool: 'memory.list' } }] });
  hub.publish({ tenantId: 'tenant-a', executionId: 'execution-2', events: [{ type: 'execution.step.started', data: { step: 3, tool: 'workspace.read' } }] });
  const stopA = hub.subscribe({ tenantId: 'tenant-a', executionId: 'execution-1' }, item => tenantA.push(item));
  hub.subscribe({ tenantId: 'tenant-b', executionId: 'execution-1' }, item => tenantB.push(item));
  hub.subscribe({ tenantId: 'tenant-a', executionId: 'execution-2' }, item => otherExecution.push(item));
  assert.equal(tenantA.length, 1);
  assert.equal(tenantB.length, 1);
  assert.equal(otherExecution.length, 1);
  assert.notDeepEqual(tenantA, tenantB);
  assert.notDeepEqual(tenantA, otherExecution);
  stopA();
});

test('hub bounds each execution buffer and removes the oldest progress item', () => {
  const hub = new ExecutionProgressHub({ maxExecutions: 10, maxEventsPerExecution: 2 });
  const received = [];
  hub.subscribe({ tenantId: 'tenant-a', executionId: 'execution-1' }, item => received.push(item));
  for (let step = 1; step <= 3; step += 1) {
    hub.publish({ tenantId: 'tenant-a', executionId: 'execution-1', events: [{ type: 'execution.step.started', data: { step, tool: 'memory.search' } }] });
  }
  const replayed = [];
  hub.subscribe({ tenantId: 'tenant-a', executionId: 'execution-1' }, item => replayed.push(item));
  assert.deepEqual(replayed.map(item => item.step), [2, 3]);
});

test('unsubscribe stops future delivery without affecting other subscribers', () => {
  const hub = new ExecutionProgressHub();
  const first = [], second = [];
  const unsubscribe = hub.subscribe({ tenantId: 'tenant-a', executionId: 'execution-1' }, item => first.push(item));
  hub.subscribe({ tenantId: 'tenant-a', executionId: 'execution-1' }, item => second.push(item));
  unsubscribe();
  hub.publish({ tenantId: 'tenant-a', executionId: 'execution-1', events: [{ type: 'execution.step.started', data: { step: 1, tool: 'memory.search' } }] });
  assert.equal(first.length, 0);
  assert.equal(second.length, 1);
});

test('a throwing subscriber cannot prevent delivery to other subscribers', () => {
  const hub = new ExecutionProgressHub();
  const received = [];
  hub.subscribe({ tenantId: 'tenant-a', executionId: 'execution-1' }, () => { throw new Error('subscriber failure'); });
  hub.subscribe({ tenantId: 'tenant-a', executionId: 'execution-1' }, item => received.push(item));
  assert.doesNotThrow(() => hub.publish({ tenantId: 'tenant-a', executionId: 'execution-1', events: [{ type: 'execution.step.started', data: { step: 1, tool: 'memory.search' } }] }));
  assert.equal(received.length, 1);
});

test('hub releases terminal execution channels and caps retained channels', () => {
  const hub = new ExecutionProgressHub({ maxExecutions: 3, maxEventsPerExecution: 100 });
  for (let index = 0; index < 12; index += 1) {
    hub.publish({ tenantId: 'tenant-a', executionId: `execution-${index}`, events: [{ type: 'execution.step.started', data: { step: 1, tool: 'memory.search' } }] });
    assert.ok(hub.channelCount <= 3);
  }
  assert.equal(hub.channelCount, 3);
  hub.publish({ tenantId: 'tenant-a', executionId: 'execution-11', events: [{ type: 'execution.completed', data: {} }] });
  assert.equal(hub.channelCount, 2);
  hub.publish({ tenantId: 'tenant-a', executionId: 'execution-10', events: [{ type: 'execution.failed', data: { message: 'private failure' } }] });
  assert.equal(hub.channelCount, 1);
  hub.publish({ tenantId: 'tenant-a', executionId: 'execution-9', events: [{ type: 'execution.cancelled', data: { reason: 'private reason' } }] });
  assert.equal(hub.channelCount, 0);
});

test('core progress projector has no infrastructure or interface imports', () => {
  const sourcePath = path.resolve(__dirname, '../../../../src/core/execution/execution-progress.js');
  const source = fs.readFileSync(sourcePath, 'utf8');
  assert.doesNotMatch(source, /require\(['"][^'"]*(?:infrastructure|interfaces)[^'"]*['"]\)/);
  assert.doesNotMatch(source, /from\s+['"][^'"]*(?:infrastructure|interfaces)[^'"]*['"]/);
});

function createContext() {
  return {
    tenantId: 'tenant-context',
    executionId: 'execution-1',
    events: [
      { id: 'event-1', type: 'execution.step.started', data: { step: 1, tool: 'memory.search' } },
      { id: 'event-2', type: 'execution.step.completed', data: { step: 1, tool: 'memory.search' } }
    ],
    snapshot() { return { executionId: this.executionId, tenantId: this.tenantId, events: this.events }; }
  };
}

function createPersistence(appendMany = async events => events) {
  return {
    async commitExecutionAggregate({ execution, events, checkpoint, options }) {
      const persistedEvents = events.length ? await appendMany(events, options) : [];
      return { snapshot: execution, events: persistedEvents, checkpoint };
    }
  };
}

test('checkpoint publishes only newly persisted events once, scoped by context identity', async () => {
  const context = createContext();
  const published = [];
  const coordinator = new ExecutionPersistenceCoordinator({
    tenantId: 'tenant-context',
    persistence: createPersistence(async events => [events[1]]),
    progressHub: { publish(payload) { published.push(payload); } }
  });
  await coordinator.checkpoint(context);
  await coordinator.checkpoint(context);
  assert.equal(published.length, 1);
  assert.equal(published[0].tenantId, 'tenant-context');
  assert.equal(published[0].executionId, 'execution-1');
  assert.deepEqual(published[0].events.map(event => event.id), ['event-2']);
  assert.equal(published[0].events[0].data.tenantId, 'tenant-context');
});

test('checkpoint does not publish when durable append fails', async () => {
  const context = createContext();
  let publishCount = 0;
  const coordinator = new ExecutionPersistenceCoordinator({
    tenantId: 'tenant-context',
    persistence: createPersistence(async () => { throw new Error('append failed'); }),
    progressHub: { publish() { publishCount += 1; } }
  });
  await assert.rejects(coordinator.checkpoint(context), /append failed/);
  assert.equal(publishCount, 0);
});

test('hub failure cannot fail a durable checkpoint', async () => {
  const context = createContext();
  const coordinator = new ExecutionPersistenceCoordinator({
    tenantId: 'tenant-context',
    persistence: createPersistence(),
    progressHub: { publish() { throw new Error('hub failed'); } }
  });
  await assert.doesNotReject(coordinator.checkpoint(context));
});

test('checkpoint persists the same event records with and without a progress hub', async () => {
  const withoutHubContext = createContext(), withHubContext = createContext();
  const withoutHub = [], withHub = [];
  const makeStore = target => createPersistence(async events => { target.push(...events); return events; });
  const plain = new ExecutionPersistenceCoordinator({ tenantId: 'tenant-context', persistence: makeStore(withoutHub) });
  const observed = new ExecutionPersistenceCoordinator({ tenantId: 'tenant-context', persistence: makeStore(withHub), progressHub: { publish() {} } });
  await plain.checkpoint(withoutHubContext);
  await observed.checkpoint(withHubContext);
  assert.deepEqual(withHub, withoutHub);
});

test('runtime exposes the progress hub for a later transport adapter', () => {
  const runtime = new OrientRuntime({ toolRegistry: {}, agentOrchestrator: {} });
  assert.equal(typeof runtime.progressHub?.subscribe, 'function');
});
