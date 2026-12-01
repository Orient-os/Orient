'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const AgentService = require('../../../../src/application/agent/agent.service');
const { finalAnswerOperationId } = require('../../../../src/application/agent/final-answer-common');

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function waitFor(predicate, timeoutMs = 1000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const poll = () => {
      if (predicate()) return resolve();
      if (Date.now() - started >= timeoutMs) return reject(new Error('condition was not reached in time'));
      setTimeout(poll, 5);
    };
    poll();
  });
}

function fixture({
  tenantId = 'tenant-a',
  statuses = {},
  streamFactory = async function* () {
    yield { type: 'delta', text: 'streamed answer' };
    yield { type: 'done' };
  },
  completeResult = { text: 'fallback answer' },
  streamError = null,
  completeError = null,
  completeThrows = false,
  timeoutMs = 30000
} = {}) {
  const records = new Map();
  const streamCalls = [];
  const completeCalls = [];
  const executions = new Map();
  const persistenceOptions = [];
  const idempotency = {
    async findByKey(key, options = {}) {
      persistenceOptions.push(options);
      const record = records.get(key) || null;
      return record && record.tenantId === options.tenantId ? record : null;
    },
    async begin(args) {
      const key = args.operationId;
      const existing = records.get(key);
      if (existing && existing.tenantId === args.tenantId) {
        return { created: false, key, record: existing };
      }
      const record = { ...args, key, tenantId: args.tenantId, status: 'running', result: null };
      records.set(key, record);
      return { created: true, key, record };
    },
    async complete(key, result, options = {}) {
      persistenceOptions.push(options);
      if (completeThrows) throw new Error('durable completion failed');
      const record = records.get(key);
      if (!record || record.tenantId !== options.tenantId || record.status !== 'running') return null;
      record.status = 'completed';
      record.result = result;
      return record;
    }
  };
  const runtime = {
    tenantId,
    finalAnswerStreamTimeoutMs: timeoutMs,
    persistence: {
      idempotency,
      executions: {
        async findById(executionId, options = {}) {
          assert.equal(options.tenantId, tenantId);
          return executions.get(executionId) || {
            executionId,
            tenantId,
            status: statuses[executionId] || 'completed',
            input: 'ما نتيجة المهمة؟',
            result: { summary: 'أدلة التنفيذ', accessToken: 'must-not-be-sent' }
          };
        }
      }
    },
    async getExecutionStatus(executionId) {
      return { executionId, status: statuses[executionId] || 'completed' };
    },
    agentOrchestrator: {
      async *completeModelStream(request, context) {
        streamCalls.push({ request, context });
        if (streamError) throw streamError;
        yield* streamFactory(request, context);
      },
      async completeModel(request) {
        completeCalls.push(request);
        if (completeError) throw completeError;
        return completeResult;
      }
    }
  };
  const service = new AgentService(runtime);
  return { service, runtime, records, executions, streamCalls, completeCalls, persistenceOptions };
}

async function collect(iterable) {
  const frames = [];
  for await (const frame of iterable) frames.push(frame);
  return frames;
}

test('streamFinalAnswer emits deltas then the exact durably saved final answer', async () => {
  const f = fixture({
    streamFactory: async function* () {
      yield { type: 'delta', text: 'hello ' };
      yield { type: 'delta', text: 'world' };
      yield { type: 'done' };
    }
  });
  const frames = await collect(f.service.streamFinalAnswer('task-leader'));
  assert.deepEqual(frames, [
    { type: 'delta', text: 'hello ' },
    { type: 'delta', text: 'world' },
    { type: 'final', text: 'hello world' }
  ]);
  const record = f.records.get(finalAnswerOperationId('tenant-a', 'task-leader'));
  assert.equal(record.status, 'completed');
  assert.deepEqual(record.result, { text: 'hello world', status: 'available' });
  assert.deepEqual(frames.at(-1), { type: 'final', text: record.result.text });
  assert.equal(f.streamCalls.length, 1);
  assert.equal(f.streamCalls[0].context.executionId, 'task-leader');
});

test('getFinalAnswer retains the existing durable answer contract', async () => {
  const f = fixture({
    streamFactory: async function* () {
      yield { type: 'delta', text: 'unused stream' };
      yield { type: 'done' };
    }
  });
  f.runtime.agentOrchestrator.completeModel = async request => {
    f.completeCalls.push(request);
    return { text: 'الإجابة القديمة المتوافقة.' };
  };
  assert.deepEqual(await f.service.getFinalAnswer('task-legacy'), {
    text: 'الإجابة القديمة المتوافقة.',
    status: 'available'
  });
  assert.equal(f.completeCalls.length, 1);
  assert.equal(f.streamCalls.length, 0);
});

test('the leader continues and persists after its consumer returns early', async () => {
  const started = deferred();
  const release = deferred();
  const f = fixture({
    streamFactory: async function* () {
      started.resolve();
      await release.promise;
      yield { type: 'delta', text: 'saved after disconnect' };
      yield { type: 'done' };
    }
  });
  const iterator = f.service.streamFinalAnswer('task-disconnected');
  const firstNext = iterator.next();
  await started.promise;
  const returnPromise = iterator.return();
  release.resolve();
  await firstNext;
  await returnPromise;
  await waitFor(() => f.records.get(finalAnswerOperationId('tenant-a', 'task-disconnected'))?.status === 'completed');
  assert.equal(f.records.get(finalAnswerOperationId('tenant-a', 'task-disconnected')).result.text, 'saved after disconnect');
});

test('two same-process followers receive the shared buffer and stream from one provider call', async () => {
  const started = deferred();
  const release = deferred();
  const f = fixture({
    streamFactory: async function* () {
      yield { type: 'delta', text: 'part one ' };
      started.resolve();
      await release.promise;
      yield { type: 'delta', text: 'part two' };
      yield { type: 'done' };
    }
  });
  const leader = f.service.streamFinalAnswer('task-followers');
  const first = await leader.next();
  assert.deepEqual(first.value, { type: 'delta', text: 'part one ' });
  await started.promise;
  const followerA = f.service.streamFinalAnswer('task-followers');
  const followerB = f.service.streamFinalAnswer('task-followers');
  const aFirst = await followerA.next();
  const bFirst = await followerB.next();
  assert.deepEqual(aFirst.value, { type: 'delta', text: 'part one ' });
  assert.deepEqual(bFirst.value, { type: 'delta', text: 'part one ' });
  release.resolve();
  const leaderRest = await collect(leader);
  const followerARest = await collect(followerA);
  const followerBRest = await collect(followerB);
  assert.deepEqual([first.value, ...leaderRest], [
    { type: 'delta', text: 'part one ' },
    { type: 'delta', text: 'part two' },
    { type: 'final', text: 'part one part two' }
  ]);
  assert.deepEqual([aFirst.value, ...followerARest], [
    { type: 'delta', text: 'part one ' },
    { type: 'delta', text: 'part two' },
    { type: 'final', text: 'part one part two' }
  ]);
  assert.deepEqual([bFirst.value, ...followerBRest], [
    { type: 'delta', text: 'part one ' },
    { type: 'delta', text: 'part two' },
    { type: 'final', text: 'part one part two' }
  ]);
  assert.equal(f.streamCalls.length, 1);
});

test('an existing non-completed reservation returns pending without calling the provider', async () => {
  const f = fixture();
  const key = finalAnswerOperationId('tenant-a', 'task-pending');
  f.records.set(key, { key, tenantId: 'tenant-a', status: 'running', result: null });
  assert.deepEqual(await collect(f.service.streamFinalAnswer('task-pending')), [{ type: 'pending' }]);
  assert.equal(f.streamCalls.length, 0);
});

test('an existing failed reservation returns unavailable', async () => {
  const f = fixture();
  const key = finalAnswerOperationId('tenant-a', 'task-failed');
  f.records.set(key, { key, tenantId: 'tenant-a', status: 'failed', result: null });
  assert.deepEqual(await collect(f.service.streamFinalAnswer('task-failed')), [{ type: 'unavailable' }]);
  assert.equal(f.streamCalls.length, 0);
});

test('a durable completion exception returns pending and never emits final', async () => {
  const f = fixture({ completeThrows: true });
  const frames = await collect(f.service.streamFinalAnswer('task-save-fails'));
  assert.equal(frames.some(frame => frame.type === 'final'), false);
  assert.deepEqual(frames.at(-1), { type: 'pending' });
});

test('the cumulative answer limit aborts the provider and emits no final frame', async () => {
  let signal;
  const f = fixture({
    streamFactory: async function* requestStream(request) {
      signal = request.signal;
      yield { type: 'delta', text: 'x'.repeat(12001) };
      yield { type: 'done' };
    }
  });
  const frames = await collect(f.service.streamFinalAnswer('task-too-large'));
  assert.deepEqual(frames, [{ type: 'unavailable' }]);
  assert.equal(signal?.aborted, true);
  assert.equal(f.records.get(finalAnswerOperationId('tenant-a', 'task-too-large')).result.status, 'unavailable');
});

test('a delta containing a control character is rejected without a final frame', async () => {
  const f = fixture({
    streamFactory: async function* () {
      yield { type: 'delta', text: 'unsafe\u0001text' };
      yield { type: 'done' };
    }
  });
  const frames = await collect(f.service.streamFinalAnswer('task-control'));
  assert.deepEqual(frames, [{ type: 'unavailable' }]);
  assert.equal(frames.some(frame => frame.type === 'final'), false);
});

test('same execution id under different tenants has isolated reservations and buffers', async () => {
  const aStarted = deferred();
  const aRelease = deferred();
  const a = fixture({
    tenantId: 'tenant-a',
    streamFactory: async function* () {
      yield { type: 'delta', text: 'tenant A' };
      aStarted.resolve();
      await aRelease.promise;
      yield { type: 'done' };
    }
  });
  const b = fixture({
    tenantId: 'tenant-b',
    streamFactory: async function* () {
      yield { type: 'delta', text: 'tenant B' };
      yield { type: 'done' };
    }
  });
  const aIterator = a.service.streamFinalAnswer('shared-execution');
  assert.deepEqual((await aIterator.next()).value, { type: 'delta', text: 'tenant A' });
  await aStarted.promise;
  const bFrames = await collect(b.service.streamFinalAnswer('shared-execution'));
  aRelease.resolve();
  const aFrames = await collect(aIterator);
  assert.deepEqual(bFrames, [
    { type: 'delta', text: 'tenant B' },
    { type: 'final', text: 'tenant B' }
  ]);
  assert.deepEqual(aFrames, [{ type: 'final', text: 'tenant A' }]);
  assert.equal(a.records.has(finalAnswerOperationId('tenant-a', 'shared-execution')), true);
  assert.equal(b.records.has(finalAnswerOperationId('tenant-b', 'shared-execution')), true);
  assert.equal(a.streamCalls.length, 1);
  assert.equal(b.streamCalls.length, 1);
});

test('an execution that is not completed returns pending without beginning a reservation', async () => {
  const f = fixture({ statuses: { 'task-running': 'running' } });
  assert.deepEqual(await collect(f.service.streamFinalAnswer('task-running')), [{ type: 'pending' }]);
  assert.equal(f.records.size, 0);
  assert.equal(f.streamCalls.length, 0);
});

test('a provider without streaming falls back to completeModel and emits one delta', async () => {
  const f = fixture({
    completeResult: { text: 'fallback answer' },
    streamError: Object.assign(new Error('stream unavailable'), { code: 'MODEL_STREAM_UNAVAILABLE' })
  });
  const frames = await collect(f.service.streamFinalAnswer('task-fallback'));
  assert.deepEqual(frames, [
    { type: 'delta', text: 'fallback answer' },
    { type: 'final', text: 'fallback answer' }
  ]);
  assert.equal(f.streamCalls.length, 1);
  assert.equal(f.completeCalls.length, 1);
});

test('stream leader slots are bounded and released after completion', async () => {
  const releases = [];
  const f = fixture({
    streamFactory: async function* () {
      const release = deferred();
      releases.push(release);
      await release.promise;
      yield { type: 'delta', text: 'done' };
      yield { type: 'done' };
    }
  });
  const leaders = [];
  for (let index = 0; index < 100; index += 1) {
    const iterator = f.service.streamFinalAnswer('task-cap-' + index);
    const firstNext = iterator.next();
    leaders.push({ iterator, firstNext });
    await waitFor(() => releases.length === index + 1);
  }
  assert.deepEqual(await collect(f.service.streamFinalAnswer('task-over-cap')), [{ type: 'unavailable' }]);
  for (const release of releases) release.resolve();
  for (const leader of leaders) {
    await leader.firstNext;
    await collect(leader.iterator);
  }
  const afterCleanup = await collect(f.service.streamFinalAnswer('task-after-cleanup'));
  assert.deepEqual(afterCleanup, [
    { type: 'delta', text: 'done' },
    { type: 'final', text: 'done' }
  ]);
});

test('stream leader timeout aborts its provider and releases its in-process slot', async () => {
  let signal;
  const f = fixture({
    timeoutMs: 15,
    streamFactory: async function* (request) {
      signal = request.signal;
      await new Promise(resolve => request.signal.addEventListener('abort', resolve, { once: true }));
      if (request.signal.aborted) return;
      yield { type: 'delta', text: 'late' };
      yield { type: 'done' };
    }
  });
  const frames = await collect(f.service.streamFinalAnswer('task-timeout'));
  assert.deepEqual(frames, [{ type: 'unavailable' }]);
  assert.equal(signal?.aborted, true);
  assert.equal(f.records.get(finalAnswerOperationId('tenant-a', 'task-timeout')).status, 'completed');
});
