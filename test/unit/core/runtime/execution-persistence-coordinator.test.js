const test = require('node:test');
const assert = require('node:assert/strict');
const ExecutionPersistenceCoordinator = require('../../../../src/core/runtime/execution-persistence-coordinator');

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const JsonPersistence = require('../../../../src/infrastructure/persistence/json-persistence');
const JsonCheckpointRepository = require('../../../../src/infrastructure/persistence/json/checkpoint.repository');
const SqlitePersistence = require('../../../../src/infrastructure/persistence/sqlite/sqlite-persistence');
const { PostgresPersistence } = require('../../../../src/infrastructure/persistence/postgres/postgres-persistence');
const { resolvePersistenceCapabilities } = require('../../../../src/core/persistence/contracts/persistence-capability-validator');
const { MANIFESTS } = require('../../../../src/infrastructure/persistence/manifests/persistence-manifest-registry');
const {
  withJsonPersistencePrincipal,
  jsonPrincipal
} = require('../../../../helpers/json-persistence-principal');

function createAggregateContext() {
  return {
    executionId: 'exec-adapter-atomic',
    tenantId: 'tenant-a',
    events: [{
      id: 'event-adapter-atomic',
      type: 'execution.progress',
      executionId: 'exec-adapter-atomic',
      data: { value: 1, tenantId: 'tenant-a' }
    }],
    snapshot() {
      return {
        executionId: this.executionId,
        tenantId: this.tenantId,
        status: 'running',
        metadata: { tenantId: this.tenantId },
        events: this.events
      };
    }
  };
}

test('JSON adapter reads no partial aggregate after checkpoint commit failure', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-json-aggregate-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));

  const persistence = withJsonPersistencePrincipal(
    new JsonPersistence({ dataDirectory: directory }),
    jsonPrincipal()
  );
  persistence.checkpoints ||= new JsonCheckpointRepository(path.join(directory, 'checkpoints.json'));
  const context = createAggregateContext();
  persistence.executions.insert({
    ...context.snapshot(),
    status: 'created'
  }, { tenantId: context.tenantId });
  persistence.checkpoints.save = () => {
    throw Object.assign(new Error('injected checkpoint commit failure'), {
      code: 'CHECKPOINT_WRITE_FAILED'
    });
  };

  const coordinator = new ExecutionPersistenceCoordinator({
    tenantId: context.tenantId,
    persistence
  });

  await assert.rejects(
    coordinator.checkpoint(context),
    error => error.code === 'CHECKPOINT_WRITE_FAILED'
  );

  assert.deepEqual({
    executionStatus: persistence.executions.findById(context.executionId, { tenantId: context.tenantId })?.status,
    events: persistence.events.findByExecutionId(context.executionId, { tenantId: context.tenantId }),
    checkpoint: persistence.checkpoints.findLatest(context.executionId, { tenantId: context.tenantId })
  }, {
    executionStatus: 'created',
    events: [],
    checkpoint: null
  });
});

test('SQLite adapter reads no partial aggregate after checkpoint commit failure', async () => {
  const persistence = new SqlitePersistence({ filePath: ':memory:' });
  try {
    const context = createAggregateContext();
    persistence.executions.insert({
      ...context.snapshot(),
      status: 'created'
    }, { tenantId: context.tenantId });
    persistence.checkpoints.save = () => {
      throw Object.assign(new Error('injected checkpoint commit failure'), {
        code: 'CHECKPOINT_WRITE_FAILED'
      });
    };

    const coordinator = new ExecutionPersistenceCoordinator({
      tenantId: context.tenantId,
      persistence
    });

    await assert.rejects(
      coordinator.checkpoint(context),
      error => error.code === 'CHECKPOINT_WRITE_FAILED'
    );

    assert.deepEqual({
      executionStatus: persistence.executions.findById(context.executionId, { tenantId: context.tenantId })?.status,
      events: persistence.events.findByExecutionId(context.executionId, { tenantId: context.tenantId }),
      checkpoint: persistence.checkpoints.findLatest(context.executionId, { tenantId: context.tenantId })
    }, {
      executionStatus: 'created',
      events: [],
      checkpoint: null
    });
  } finally {
    persistence.close();
  }
});


test('adapter declaring execution.atomicCommit SUPPORTED without commitExecutionAggregate fails closed', async () => {
  const capabilities = resolvePersistenceCapabilities({
    adapter: 'sqlite',
    profile: 'local'
  });
  assert.equal(capabilities.capabilities['execution.atomicCommit'].status, 'SUPPORTED');

  const calls = [];
  const persistence = {
    executions: {
      async update(executionId, snapshot) {
        calls.push(['execution', executionId]);
        return snapshot;
      }
    },
    events: {
      async appendMany(events) {
        calls.push(['events', events.length]);
        return events;
      }
    },
    checkpoints: {
      async save(snapshot) {
        calls.push(['checkpoint', snapshot.executionId]);
        return snapshot;
      }
    }
  };
  assert.equal(typeof persistence.commitExecutionAggregate, 'undefined');

  const context = createAggregateContext();
  const coordinator = new ExecutionPersistenceCoordinator({
    persistence,
    tenantId: context.tenantId,
    persistenceCapabilities: capabilities
  });

  await assert.rejects(
    coordinator.checkpoint(context),
    error => error.code === 'ATOMIC_EXECUTION_COMMIT_UNSUPPORTED'
  );
  assert.deepEqual(calls, []);
  assert.equal(coordinator.persistedEventOffsets.get(context), undefined);
});

test('JSON with manifest-declared SUPPORTED atomic commit contract commits through commitExecutionAggregate', async t => {
  assert.equal(MANIFESTS.json.capabilities['execution.atomicCommit'].status, 'SUPPORTED');

  const capabilities = resolvePersistenceCapabilities({
    adapter: 'json',
    profile: 'local'
  });
  assert.equal(capabilities.capabilities['execution.atomicCommit'].status, 'SUPPORTED');

  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-json-atomic-contract-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));

  const persistence = withJsonPersistencePrincipal(
    new JsonPersistence({ dataDirectory: directory }),
    jsonPrincipal()
  );
  const context = createAggregateContext();
  persistence.executions.insert({
    ...context.snapshot(),
    status: 'created'
  }, { tenantId: context.tenantId });

  let aggregateCalls = 0;
  const commitExecutionAggregate = persistence.commitExecutionAggregate.bind(persistence);
  persistence.commitExecutionAggregate = async input => {
    aggregateCalls += 1;
    return commitExecutionAggregate(input);
  };

  const coordinator = new ExecutionPersistenceCoordinator({
    persistence,
    tenantId: context.tenantId,
    persistenceCapabilities: capabilities
  });

  const result = await coordinator.checkpoint(context);

  assert.equal(aggregateCalls, 1);
  assert.equal(result.snapshot.executionId, context.executionId);
  assert.equal(result.eventCount, 1);
  assert.equal(result.checkpoint.snapshot.executionId, context.executionId);
  assert.equal(
    persistence.executions.findById(context.executionId, { tenantId: context.tenantId })?.status,
    'running'
  );
  assert.equal(
    persistence.events.findByExecutionId(context.executionId, { tenantId: context.tenantId }).length,
    1
  );
  assert.ok(
    persistence.checkpoints.findLatest(context.executionId, { tenantId: context.tenantId })
  );
});

test('Postgres adapter without atomic aggregate capability uses the legacy checkpoint path', async () => {
  const persistence = new PostgresPersistence({
    pool: { query: async () => ({ rows: [], rowCount: 0 }) }
  });
  const capabilities = resolvePersistenceCapabilities({
    adapter: 'postgres',
    profile: 'postgres'
  });
  assert.equal(capabilities.capabilities['execution.atomicCommit'].status, 'UNSUPPORTED');
  assert.equal(typeof persistence.commitExecutionAggregate, 'undefined');

  const calls = [];
  persistence.executions.update = async (executionId, snapshot, options) => {
    calls.push(['execution', executionId, options.tenantId]);
    return { ...snapshot };
  };
  persistence.events.appendMany = async (events, options) => {
    calls.push(['events', events.map(event => event.id), options.tenantId]);
    return events;
  };
  persistence.checkpoints.save = async (snapshot, options) => {
    calls.push(['checkpoint', snapshot.executionId, options.reason]);
    return { checkpointId: 'checkpoint-legacy', snapshot };
  };

  const context = createAggregateContext();
  const published = [];
  const coordinator = new ExecutionPersistenceCoordinator({
    persistence,
    tenantId: context.tenantId,
    persistenceCapabilities: capabilities,
    progressHub: { publish(value) { published.push(value); } }
  });

  const result = await coordinator.checkpoint(context, 'update', 'runtime_checkpoint');

  assert.deepEqual(calls.map(call => call[0]), ['execution', 'events', 'checkpoint']);
  assert.equal(result.snapshot.executionId, context.executionId);
  assert.deepEqual(result.events.map(event => event.id), ['event-adapter-atomic']);
  assert.equal(result.checkpoint.checkpointId, 'checkpoint-legacy');
  assert.equal(coordinator.persistedEventOffsets.get(context), context.events.length);
  assert.equal(published.length, 1);
});

test('checkpoint does not advance event offset when durable event append fails', async () => {
  const calls = [];
  let appendAttempts = 0;
  const context = {
    tenantId: 'tenant-a',
    events: [{ id: 'event-1', type: 'test', data: { value: 1 } }],
    snapshot() {
      return {
        executionId: 'exec-1',
        tenantId: this.tenantId,
        events: this.events
      };
    }
  };

  const coordinator = new ExecutionPersistenceCoordinator({
    tenantId: 'tenant-a',
    persistence: {
      executions: {
        async update() {
          return context.snapshot();
        }
      },
      events: {
        async appendMany(events) {
          appendAttempts += 1;
          calls.push(events.map(event => event.id));
          if (appendAttempts === 1) {
            throw Object.assign(new Error('event store unavailable'), {
              code: 'PERSISTENCE_FAILURE'
            });
          }
          return events;
        }
      },
      checkpoints: {
        async save(snapshot) {
          return snapshot;
        }
      },
      async commitExecutionAggregate({ execution, events, checkpoint }) {
        const persistedExecution = await this.executions.update(execution.executionId, execution);
        const persistedEvents = await this.events.appendMany(events);
        const persistedCheckpoint = await this.checkpoints.save(checkpoint);
        return {
          snapshot: persistedExecution,
          events: persistedEvents,
          checkpoint: persistedCheckpoint
        };
      }
    }
  });

  await assert.rejects(
    coordinator.checkpoint(context),
    error => error.code === 'PERSISTENCE_FAILURE'
  );

  await coordinator.checkpoint(context);

  assert.equal(appendAttempts, 2);
  assert.deepEqual(calls, [['event-1'], ['event-1']]);
});

function createCheckpointFailureFixture() {
  const durable = { executions: [], events: [] };
  const published = [];
  const context = {
    executionId: 'exec-atomic',
    tenantId: 'tenant-a',
    events: [{ id: 'event-atomic', type: 'execution.progress', data: { value: 1 } }],
    snapshot() {
      return {
        executionId: this.executionId,
        tenantId: this.tenantId,
        status: 'running',
        events: this.events
      };
    }
  };
  const persistence = {
    checkpoints: {
      async save() {
        throw Object.assign(new Error('checkpoint commit failed'), {
          code: 'CHECKPOINT_WRITE_FAILED'
        });
      }
    },
    async commitExecutionAggregate({ execution, events, checkpoint, options }) {
      // Stage the complete next state privately. Nothing becomes durable until
      // the checkpoint operation succeeds; a rejection leaves both stores intact.
      const nextExecutions = [...durable.executions, execution];
      const nextEvents = [...durable.events, ...events];
      const committedCheckpoint = await this.checkpoints.save(checkpoint, options);

      durable.executions = nextExecutions;
      durable.events = nextEvents;

      return {
        snapshot: execution,
        events,
        checkpoint: committedCheckpoint
      };
    }
  };
  const coordinator = new ExecutionPersistenceCoordinator({
    tenantId: 'tenant-a',
    progressHub: { publish(value) { published.push(value); } },
    persistence
  });

  return { coordinator, context, durable, published };
}

test('checkpoint failure does not leave the execution record persisted', async () => {
  const { coordinator, context, durable } = createCheckpointFailureFixture();

  await assert.rejects(
    coordinator.checkpoint(context),
    error => error.code === 'CHECKPOINT_WRITE_FAILED'
  );

  assert.deepEqual(durable.executions, []);
});

test('checkpoint failure does not leave execution events persisted', async () => {
  const { coordinator, context, durable } = createCheckpointFailureFixture();

  await assert.rejects(
    coordinator.checkpoint(context),
    error => error.code === 'CHECKPOINT_WRITE_FAILED'
  );

  assert.deepEqual(durable.events, []);
});

test('checkpoint failure does not advance the persisted event offset', async () => {
  const { coordinator, context } = createCheckpointFailureFixture();

  await assert.rejects(
    coordinator.checkpoint(context),
    error => error.code === 'CHECKPOINT_WRITE_FAILED'
  );

  assert.equal(coordinator.persistedEventOffsets.get(context), undefined);
});

test('checkpoint failure does not publish progress', async () => {
  const { coordinator, context, published } = createCheckpointFailureFixture();

  await assert.rejects(
    coordinator.checkpoint(context),
    error => error.code === 'CHECKPOINT_WRITE_FAILED'
  );

  assert.deepEqual(published, []);
});
