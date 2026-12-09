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
  completeNever = false,
  completeReturnsNull = false,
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
      if (record && record.tenantId === options.tenantId &&
          options.persistencePrincipal && record.ownerId !== options.persistencePrincipal.ownerId) {
        throw Object.assign(new Error('principal does not own final-answer reservation'), { code: 'OWNER_SCOPE_MISMATCH' });
      }
      return record && record.tenantId === options.tenantId ? record : null;
    },
    async begin(args) {
      const key = args.operationId;
      const existing = records.get(key);
      if (existing && existing.tenantId === args.tenantId) {
        return { created: false, key, record: existing };
      }
      const record = {
        ...args,
        key,
        tenantId: args.tenantId,
        ownerId: args.persistencePrincipal?.ownerId ?? null,
        status: 'running',
        result: null
      };
      records.set(key, record);
      return { created: true, key, record };
    },
    async complete(key, result, options = {}) {
      persistenceOptions.push(options);
      if (completeThrows) throw new Error('durable completion failed');
      if (completeNever) return await new Promise(() => {});
      if (completeReturnsNull) return null;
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
          assert.equal(options.tenantId, runtime.tenantId);
          return executions.get(executionId) || {
            executionId,
            tenantId: runtime.tenantId,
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

test('an active stream rejects a follower with a different persistence owner before subscription', async () => {
  const started = deferred();
  const release = deferred();
  const f = fixture({
    streamFactory: async function* () {
      yield { type: 'delta', text: 'private owner answer' };
      started.resolve();
      await release.promise;
      yield { type: 'done' };
    }
  });
  const ownerA = { ownerId: 'owner-a', tenantId: 'tenant-a', sessionId: 'session-a' };
  const ownerB = { ownerId: 'owner-b', tenantId: 'tenant-a', sessionId: 'session-b' };
  const leader = f.service.streamFinalAnswer('task-owner-boundary', { persistencePrincipal: ownerA });
  assert.deepEqual((await leader.next()).value, { type: 'delta', text: 'private owner answer' });
  await started.promise;

  const follower = f.service.streamFinalAnswer('task-owner-boundary', { persistencePrincipal: ownerB });
  await assert.rejects(follower.next(), { code: 'OWNER_SCOPE_MISMATCH' });
  const ownerlessFrames = await collect(f.service.streamFinalAnswer('task-owner-boundary'));
  assert.deepEqual(ownerlessFrames, [{ type: 'pending' }]);
  assert.equal(
    f.service.finalAnswerStreams.get(JSON.stringify(['tenant-a', 'task-owner-boundary', 'owner-a'])).followers,
    0
  );

  release.resolve();
  await collect(leader);
  assert.equal(f.streamCalls.length, 1);
});

test('same-owner follower returns pending without subscribing when execution is no longer completed', async () => {
  const started = deferred();
  const release = deferred();
  const f = fixture({
    streamFactory: async function* () {
      yield { type: 'delta', text: 'leader prefix' };
      started.resolve();
      await release.promise;
      yield { type: 'delta', text: 'leader suffix' };
      yield { type: 'done' };
    }
  });
  const principal = { ownerId: 'owner-a', tenantId: 'tenant-a', sessionId: 'session-a' };
  const leader = f.service.streamFinalAnswer('task-owner-running', { persistencePrincipal: principal });
  assert.deepEqual((await leader.next()).value, { type: 'delta', text: 'leader prefix' });
  await started.promise;

  f.runtime.getExecutionStatus = async executionId => ({ executionId, status: 'running' });
  const followerFrames = await collect(
    f.service.streamFinalAnswer('task-owner-running', { persistencePrincipal: principal })
  );
  assert.deepEqual(followerFrames, [{ type: 'pending' }]);
  assert.equal(
    f.service.finalAnswerStreams.get(JSON.stringify(['tenant-a', 'task-owner-running', 'owner-a'])).followers,
    0
  );

  release.resolve();
  const leaderFrames = await collect(leader);
  assert.deepEqual(leaderFrames, [
    { type: 'delta', text: 'leader suffix' },
    { type: 'final', text: 'leader prefixleader suffix' }
  ]);
  assert.equal(f.streamCalls.length, 1);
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
  assert.equal(f.service.finalAnswerStreams.size, 0);
});

test('a null result from repository.complete returns pending and never emits final', async () => {
  const f = fixture({ completeReturnsNull: true });
  const frames = await collect(f.service.streamFinalAnswer('task-null-complete'));
  assert.equal(frames.some(frame => frame.type === 'final'), false);
  assert.deepEqual(frames.at(-1), { type: 'pending' });
  assert.equal(f.service.finalAnswerStreams.size, 0);
});

test('a stalled repository.complete is timed out and releases the registry slot', async () => {
  const f = fixture({ completeNever: true, timeoutMs: 15 });
  const frames = await collect(f.service.streamFinalAnswer('task-db-timeout'));
  assert.equal(frames.some(frame => frame.type === 'final'), false);
  assert.deepEqual(frames.at(-1), { type: 'pending' });
  assert.equal(f.service.finalAnswerStreams.size, 0);
});

test('multiple deltas whose cumulative length exceeds 12000 abort and emit no final frame', async () => {
  let signal;
  const f = fixture({
    streamFactory: async function* requestStream(request) {
      signal = request.signal;
      yield { type: 'delta', text: 'x'.repeat(6000) };
      yield { type: 'delta', text: 'y'.repeat(6001) };
      yield { type: 'done' };
    }
  });
  const frames = await collect(f.service.streamFinalAnswer('task-too-large'));
  assert.equal(frames[0].type, 'delta');
  assert.equal(frames[0].text.length, 6000);
  assert.deepEqual(frames.at(-1), { type: 'unavailable' });
  assert.equal(frames.some(frame => frame.type === 'final'), false);
  assert.equal(signal?.aborted, true);
  assert.equal(f.records.get(finalAnswerOperationId('tenant-a', 'task-too-large')).result.status, 'unavailable');
  assert.equal(f.service.finalAnswerStreams.size, 0);
});

test('multiple deltas totaling exactly 12000 characters are accepted', async () => {
  const f = fixture({
    streamFactory: async function* () {
      yield { type: 'delta', text: 'a'.repeat(6000) };
      yield { type: 'delta', text: 'b'.repeat(6000) };
      yield { type: 'done' };
    }
  });
  const frames = await collect(f.service.streamFinalAnswer('task-exact-limit'));
  assert.equal(frames.length, 3);
  assert.equal(frames[0].text.length, 6000);
  assert.equal(frames[1].text.length, 6000);
  assert.equal(frames[2].type, 'final');
  assert.equal(frames[2].text.length, 12000);
  assert.equal(f.records.get(finalAnswerOperationId('tenant-a', 'task-exact-limit')).result.text, frames[2].text);
  assert.equal(f.service.finalAnswerStreams.size, 0);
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
  assert.equal(f.service.finalAnswerStreams.size, 0);
});

test('same service isolates same execution id by tenant in the registry and durable key', async () => {
  const aStarted = deferred();
  const aRelease = deferred();
  const f = fixture({
    tenantId: 'tenant-a',
    streamFactory: async function* () {
      const tenant = f.runtime.tenantId;
      yield { type: 'delta', text: tenant };
      if (tenant === 'tenant-a') {
        aStarted.resolve();
        await aRelease.promise;
      }
      yield { type: 'done' };
    }
  });

  const aIterator = f.service.streamFinalAnswer('shared-execution');
  assert.deepEqual((await aIterator.next()).value, { type: 'delta', text: 'tenant-a' });
  await aStarted.promise;

  f.runtime.tenantId = 'tenant-b';
  const bFrames = await collect(f.service.streamFinalAnswer('shared-execution'));
  f.runtime.tenantId = 'tenant-a';
  aRelease.resolve();
  const aFrames = await collect(aIterator);

  assert.deepEqual(bFrames, [
    { type: 'delta', text: 'tenant-b' },
    { type: 'final', text: 'tenant-b' }
  ]);
  assert.deepEqual(aFrames, [{ type: 'final', text: 'tenant-a' }]);
  assert.equal(f.records.has(finalAnswerOperationId('tenant-a', 'shared-execution')), true);
  assert.equal(f.records.has(finalAnswerOperationId('tenant-b', 'shared-execution')), true);
  assert.equal(f.service.finalAnswerStreams.size, 0);
  assert.equal(f.streamCalls.length, 2);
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

test('a stream failure after partial deltas does not send a duplicate full-answer fallback', async () => {
  const f = fixture({
    completeResult: { text: 'complete fallback answer' },
    streamFactory: async function* () {
      yield { type: 'delta', text: 'visible prefix ' };
      throw Object.assign(new Error('stream dropped'), { code: 'MODEL_STREAM_UNAVAILABLE' });
    }
  });
  const frames = await collect(f.service.streamFinalAnswer('task-partial-stream-fallback'));
  assert.deepEqual(frames, [
    { type: 'delta', text: 'visible prefix ' },
    { type: 'unavailable' }
  ]);
  assert.equal(f.completeCalls.length, 0);
  assert.equal(frames.some(frame => frame.type === 'final'), false);
  assert.equal(f.service.finalAnswerStreams.size, 0);
});

test('same-process follower limit accepts 20 followers and rejects the 21st', async () => {
  const started = deferred();
  const release = deferred();
  const f = fixture({
    streamFactory: async function* () {
      yield { type: 'delta', text: 'shared' };
      started.resolve();
      await release.promise;
      yield { type: 'done' };
    }
  });
  const leader = f.service.streamFinalAnswer('task-follower-cap');
  assert.deepEqual((await leader.next()).value, { type: 'delta', text: 'shared' });
  await started.promise;

  const followers = [];
  for (let index = 0; index < 20; index += 1) {
    const iterator = f.service.streamFinalAnswer('task-follower-cap');
    followers.push({ iterator, first: iterator.next() });
  }
  await waitFor(() => f.service.finalAnswerStreams.get(JSON.stringify(['tenant-a', 'task-follower-cap', null]))?.followers === 20);
  assert.deepEqual(await collect(f.service.streamFinalAnswer('task-follower-cap')), [{ type: 'unavailable' }]);

  release.resolve();
  await collect(leader);
  for (const follower of followers) {
    await follower.first;
    await collect(follower.iterator);
  }
  assert.equal(f.streamCalls.length, 1);
  assert.equal(f.service.finalAnswerStreams.size, 0);
});

test('concurrent leader admission is capped at 100 without orphaning over-cap reservations', async () => {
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

  const attempts = Array.from({ length: 110 }, (_, index) => {
    const executionId = 'task-concurrent-cap-' + index;
    const iterator = f.service.streamFinalAnswer(executionId);
    return { executionId, iterator, first: iterator.next() };
  });
  await waitFor(() => releases.length === 100);
  for (const release of releases) release.resolve();

  const firstFrames = await Promise.all(attempts.map(attempt => attempt.first));
  const accepted = attempts.filter((attempt, index) => firstFrames[index].value?.type === 'delta');
  const rejected = attempts.filter((attempt, index) => firstFrames[index].value?.type === 'unavailable');
  assert.equal(accepted.length, 100);
  assert.equal(rejected.length, 10);
  for (const attempt of rejected) {
    assert.equal(f.records.has(finalAnswerOperationId('tenant-a', attempt.executionId)), false);
  }

  for (const attempt of accepted) await collect(attempt.iterator);
  assert.equal(f.service.finalAnswerStreams.size, 0);
  assert.equal(f.service.finalAnswerStreamAdmissions.size, 0);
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
  assert.equal(f.service.finalAnswerStreams.size, 0);
});

test('AbortSignal releases a waiting follower promptly without cancelling the leader', async () => {
  const started = deferred();
  const release = deferred();
  const f = fixture({
    timeoutMs: 1000,
    streamFactory: async function* () {
      yield { type: 'delta', text: 'leader prefix' };
      started.resolve();
      await release.promise;
      yield { type: 'delta', text: 'leader suffix' };
      yield { type: 'done' };
    }
  });
  const principal = { ownerId: 'owner-a', tenantId: 'tenant-a', sessionId: 'session-a' };
  const key = JSON.stringify(['tenant-a', 'task-abort-follower', 'owner-a']);
  const leader = f.service.streamFinalAnswer('task-abort-follower', { persistencePrincipal: principal });
  assert.deepEqual((await leader.next()).value, { type: 'delta', text: 'leader prefix' });
  await started.promise;

  const controller = new AbortController();
  const follower = f.service.streamFinalAnswer('task-abort-follower', {
    persistencePrincipal: principal,
    signal: controller.signal
  });
  assert.deepEqual((await follower.next()).value, { type: 'delta', text: 'leader prefix' });
  const stream = f.service.finalAnswerStreams.get(key);
  assert.equal(stream.subscribers.size, 2);
  const waitingNext = follower.next();
  controller.abort();

  const woke = await Promise.race([
    waitingNext,
    new Promise(resolve => setTimeout(() => resolve({ done: false }), 500))
  ]);
  const subscriberCountAfterAbort = stream.subscribers.size;

  release.resolve();
  await collect(leader);
  if (!woke.done) {
    await waitingNext;
    await follower.return();
  }

  assert.equal(woke.done, true);
  assert.equal(subscriberCountAfterAbort, 1);
  assert.equal(f.records.get(finalAnswerOperationId('tenant-a', 'task-abort-follower')).status, 'completed');
  assert.equal(f.service.finalAnswerStreams.size, 0);
});

