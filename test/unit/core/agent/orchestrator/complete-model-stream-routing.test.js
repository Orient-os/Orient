'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const AgentOrchestrator =
  require('../../../../../src/core/agent/orchestrator/agent-orchestrator');
const ModelRouter =
  require('../../../../../src/core/model/model-router');

function orchestrator({ modelRouter, eventPublisher = null }) {
  return new AgentOrchestrator({
    planner: { async plan() {} },
    planValidator: { validate: plan => ({ valid: true, steps: plan.steps || [] }) },
    replanner: { decide: () => ({}) },
    decisionEngine: { decide: () => ({}) },
    recoveryEngine: { recover: () => ({}) },
    eventPublisher,
    modelRouter
  });
}

test('providerFor exposes immutable streaming capability without exposing the provider', () => {
  const withoutStream = {
    id: 'without-stream',
    locality: 'local',
    capabilities: ['chat'],
    async complete() { return { text: 'complete' }; }
  };
  const withStream = {
    ...withoutStream,
    id: 'with-stream',
    async *completeStream() {
      yield { type: 'delta', text: 'streamed' };
      yield { type: 'done' };
    }
  };
  const router = new ModelRouter({
    providers: [withoutStream, withStream],
    consentGate: () => true
  });
  const unsupported = router.providerFor('without-stream');
  const supported = router.providerFor('with-stream');

  assert.equal(unsupported.supportsStreaming, false);
  assert.equal(supported.supportsStreaming, true);
  assert.equal(Object.isFrozen(unsupported), true);
  assert.equal(Object.hasOwn(unsupported, 'provider'), false);
});

test('completeModelStream rejects unsupported provider before yielding any delta', async () => {
  let providerStreamCalls = 0;
  const modelRouter = {
    route: () => ({ providerId: 'no-stream', reason: 'local' }),
    providerFor: () => ({
      supportsStreaming: false,
      async *completeStream() {
        providerStreamCalls += 1;
        yield { type: 'delta', text: 'must not escape' };
      }
    }),
    async *completeStream() {
      providerStreamCalls += 1;
      yield { type: 'delta', text: 'must not escape' };
    }
  };
  const items = [];

  await assert.rejects(async () => {
    for await (const item of orchestrator({ modelRouter }).completeModelStream({ prompt: 'hello' })) {
      items.push(item);
    }
  }, error => error.code === 'MODEL_STREAM_UNAVAILABLE');

  assert.deepEqual(items, []);
  assert.equal(providerStreamCalls, 0);
});

test('completeModelStream publishes routing completion before the first delta', async () => {
  const events = [];
  const routing = { providerId: 'stream-provider', reason: 'local' };
  const modelRouter = {
    route: () => routing,
    providerFor: () => ({
      supportsStreaming: true,
      async *completeStream() {
        yield { type: 'delta', text: 'hello' };
        yield { type: 'done' };
      }
    }),
    async *completeStream() {
      yield { type: 'delta', text: 'legacy path' };
      yield { type: 'done' };
    }
  };
  const items = [];
  const service = orchestrator({
    modelRouter,
    eventPublisher: {
      async publish(event) {
        events.push(event);
        return event;
      }
    }
  });

  for await (const item of service.completeModelStream(
    { prompt: 'hello' },
    { executionId: 'execution-1', goalId: 'goal-1' }
  )) {
    if (item.type === 'delta') {
      assert.equal(events.length, 1);
      assert.equal(events[0].type, 'model.routing.completed');
      assert.equal(events[0].data.routing, routing);
    }
    items.push(item);
  }

  assert.deepEqual(items, [
    { type: 'delta', text: 'hello' },
    { type: 'done' }
  ]);
  assert.equal(events[0].executionId, 'execution-1');
  assert.equal(events[0].goalId, 'goal-1');
});

test('providerFor streaming still rejects when remote consent is denied', async () => {
  const remote = {
    id: 'remote',
    locality: 'remote',
    capabilities: ['chat'],
    async complete() { return { text: 'complete' }; },
    async *completeStream() {
      yield { type: 'delta', text: 'must not escape' };
      yield { type: 'done' };
    }
  };
  const router = new ModelRouter({
    providers: [remote],
    consentGate: () => false
  });
  const exposed = router.providerFor('remote');

  await assert.rejects(async () => {
    for await (const item of exposed.completeStream({ prompt: 'private' })) {
      assert.fail('unexpected stream item: ' + JSON.stringify(item));
    }
  }, error => error.code === 'MODEL_PROVIDER_CONSENT_REQUIRED');
});

test('completeModelStream preserves the legacy router fallback and accepts context', async () => {
  const request = { prompt: 'legacy request' };
  const context = { executionId: 'legacy-execution', goalId: 'legacy-goal' };
  const received = [];
  const modelRouter = {
    async *completeStream(actualRequest) {
      received.push(actualRequest);
      yield { type: 'delta', text: 'legacy answer' };
      yield { type: 'done' };
    }
  };
  const items = [];

  for await (const item of orchestrator({ modelRouter }).completeModelStream(request, context)) {
    items.push(item);
  }

  assert.deepEqual(received, [request]);
  assert.deepEqual(items, [
    { type: 'delta', text: 'legacy answer' },
    { type: 'done' }
  ]);
});
