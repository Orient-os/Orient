const test = require('node:test');
const assert = require('node:assert/strict');
const ExecutionPersistenceCoordinator = require('../../../../src/core/runtime/execution-persistence-coordinator');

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
  const coordinator = new ExecutionPersistenceCoordinator({
    tenantId: 'tenant-a',
    progressHub: { publish(value) { published.push(value); } },
    persistence: {
      executions: {
        async update(_id, snapshot) {
          durable.executions.push(snapshot);
          return snapshot;
        }
      },
      events: {
        async appendMany(events) {
          durable.events.push(...events);
          return events;
        }
      },
      checkpoints: {
        async save() {
          throw Object.assign(new Error('checkpoint commit failed'), {
            code: 'CHECKPOINT_WRITE_FAILED'
          });
        }
      }
    }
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
