'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const createServer = require('../../src/interfaces/http/server');
const createAgentRoutes = require('../../src/interfaces/http/routes/agent.routes');
const OwnerAuthService = require('../../src/core/security/owner-auth-service');

const PASSWORD = 'owner-chat-stream-integration-password';

async function fixture(t, ownerId = 'owner-sse') {
  const calls = { status: 0, subscribe: 0, unsubscribe: 0, stream: 0, final: 0, callbacks: [] };
  const state = {
    status: { executionId: 'stream-1', status: 'completed' },
    statuses: null,
    stream: async function* () { yield { type: 'delta', text: 'answer' }; yield { type: 'final', text: 'answer' }; },
    streamError: null,
    finalError: null
  };
  const service = {
    runtime: { tenantId: 'tenant-sse', ownerChatSseMaxAgeMs: 1000, ownerChatSseHeartbeatMs: 25, finalAnswerStreamTimeoutMs: 50 },
    async getExecutionStatus(id, options) {
      calls.status++;
      calls.principal = options?.persistencePrincipal;
      if (state.statuses?.length) return state.statuses.shift();
      return state.status;
    },
    subscribeProgress(id, { onProgress }) {
      calls.subscribe++;
      calls.callbacks.push(onProgress);
      return () => { calls.unsubscribe++; };
    },
    streamFinalAnswer(id, options) {
      calls.stream++;
      calls.signal = options?.signal;
      if (state.streamError) throw state.streamError;
      return state.stream(id, options);
    },
    async getExecutionEvents(id) {
      return [{ id: 'legacy-1', type: 'execution.started', executionId: id, timestamp: new Date().toISOString(), sequence: 1, data: {} }];
    }
  };
  const routes = createAgentRoutes(service, {
    onFinalAnswer: async payload => {
      calls.final++;
      calls.finalPayload = payload;
      if (state.finalError) throw state.finalError;
    }
  });
  const ownerAuth = new OwnerAuthService({ password: PASSWORD });
  const server = createServer({
    memoryRoutes: { home() {}, add() {}, delete() {} },
    agentRoutes: routes,
    ownerAuth,
    tenantId: 'tenant-sse',
    ownerId
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const login = await fetch(origin + '/owner/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', Origin: origin },
    body: JSON.stringify({ password: PASSWORD })
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  t.after(async () => {
    if (server.listening) await new Promise(resolve => server.close(() => resolve()));
  });
  return { origin, cookie, server, routes, service, state, calls };
}

async function sharedOwnerFixture(t, base, ownerId) {
  const ownerAuth = new OwnerAuthService({ password: PASSWORD });
  const server = createServer({
    memoryRoutes: { home() {}, add() {}, delete() {} },
    agentRoutes: base.routes,
    ownerAuth,
    tenantId: 'tenant-sse',
    ownerId
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const login = await fetch(origin + '/owner/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', Origin: origin },
    body: JSON.stringify({ password: PASSWORD })
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  t.after(async () => {
    if (server.listening) await new Promise(resolve => server.close(() => resolve()));
  });
  return { origin, cookie, server, service: base.service, routes: base.routes };
}

function request(f, id = 'stream-1', signal) {
  return fetch(f.origin + '/owner/chat/' + id + '/stream', {
    headers: { Cookie: f.cookie },
    ...(signal ? { signal } : {})
  });
}

async function readUntil(reader, marker, timeoutMs = 1500) {
  let text = '';
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let timer;
    const part = await Promise.race([
      reader.read(),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('SSE read timed out')), deadline - Date.now()); })
    ]).finally(() => clearTimeout(timer));
    if (part.done) break;
    text += new TextDecoder().decode(part.value);
    if (text.includes(marker)) return text;
  }
  throw new Error('Expected stream frame missing: ' + marker);
}

test('owner chat SSE endpoint contract', async t => {
  await t.test('1 unauthenticated request is JSON 401 and never subscribes', async t => {
    const f = await fixture(t);
    const r = await fetch(f.origin + '/owner/chat/stream-1/stream');
    assert.equal(r.status, 401);
    assert.ok(r.headers.get('content-type').includes('application/json'));
    assert.equal(f.calls.subscribe, 0);
    assert.equal(f.calls.stream, 0);
  });

  await t.test('2 shared service returns an execution only to owner A; owner B gets JSON 404 before either stream call', async t => {
    const f = await fixture(t, 'owner-a');
    f.service.getExecutionStatus = async (id, options) => {
      f.calls.status++;
      f.calls.principal = options?.persistencePrincipal;
      return options?.persistencePrincipal?.ownerId === 'owner-a'
        ? { executionId: id, status: 'completed' }
        : null;
    };
    const ownerB = await sharedOwnerFixture(t, f, 'owner-b');
    const denied = await request(ownerB);
    assert.equal(denied.status, 404);
    assert.match(denied.headers.get('content-type') || '', /^application\\/json/i);
    assert.doesNotMatch(denied.headers.get('content-type') || '', /text\\/event-stream/i);
    assert.equal(f.calls.subscribe, 0);
    assert.equal(f.calls.stream, 0);

    const allowed = await request(f);
    assert.equal(allowed.status, 200);
    assert.ok((await allowed.text()).includes('event: final'));
    assert.equal(f.calls.subscribe, 1);
    assert.equal(f.calls.stream, 1);
  });

  await t.test('3 missing execution is JSON 404 without SSE headers', async t => {
    const f = await fixture(t);
    f.state.status = null;
    const r = await request(f, 'missing');
    assert.equal(r.status, 404);
    assert.ok(r.headers.get('content-type').includes('application/json'));
    assert.equal(f.calls.subscribe, 0);
  });

  await t.test('4 completed execution streams delta then final and closes', async t => {
    const f = await fixture(t);
    const r = await request(f);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-type'), 'text/event-stream; charset=utf-8');
    assert.equal(r.headers.get('cache-control'), 'no-cache, no-transform');
    assert.equal(r.headers.get('x-accel-buffering'), 'no');
    const body = await r.text();
    assert.ok(body.indexOf('event: delta') >= 0 && body.indexOf('event: final') > body.indexOf('event: delta'));
    assert.equal(f.calls.stream, 1);
    assert.equal(f.calls.final, 1);
  });

  await t.test('5 running execution streams progress then final on one connection', async t => {
    const f = await fixture(t);
    f.service.runtime.ownerChatSseMaxAgeMs = 3000;
    f.state.statuses = [{ status: 'running' }, { status: 'completed' }];
    f.state.stream = async function* () { yield { type: 'final', text: 'finished' }; };
    const r = await request(f);
    assert.equal(r.status, 200);
    const reader = r.body.getReader();
    const result = readUntil(reader, 'event: final');
    await new Promise(resolve => setTimeout(resolve, 20));
    f.calls.callbacks[0]?.({ type: 'progress', phase: 'running', step: 1, text: 'working' });
    const body = await result;
    assert.ok(body.includes('event: progress'));
    assert.ok(body.includes('event: final'));
    await reader.cancel().catch(() => {});
  });

  await t.test('6 unavailable after partial delta is terminal without a duplicate final', async t => {
    const f = await fixture(t);
    f.state.stream = async function* () { yield { type: 'delta', text: 'part' }; yield { type: 'unavailable' }; };
    const r = await request(f);
    assert.equal(r.status, 200);
    const body = await r.text();
    assert.ok(body.includes('event: delta'));
    assert.ok(body.includes('event: unavailable'));
    assert.ok(!body.includes('event: final'));
  });

  await t.test('7 disconnect unsubscribes while detached leader work completes', async t => {
    const f = await fixture(t);
    let leaderFinished = false;
    let persistedRecord = null;
    f.state.stream = async function* () {
      await new Promise(resolve => setTimeout(resolve, 70));
      leaderFinished = true;
      // Model the detached leader's durable completion before publishing final.
      persistedRecord = { status: 'completed', text: 'durable' };
      yield { type: 'final', text: persistedRecord.text };
    };
    const controller = new AbortController();
    const r = await request(f, 'stream-1', controller.signal);
    assert.equal(r.status, 200);
    controller.abort();
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(f.calls.unsubscribe, 1);
    assert.equal(leaderFinished, true);
    assert.deepEqual(persistedRecord, { status: 'completed', text: 'durable' });
    assert.equal(f.calls.final, 0, 'disconnect before final must skip the HTTP onFinalAnswer callback');
  });

  await t.test('8 disconnect aborts a follower waiting for its next frame', async t => {
    const f = await fixture(t);
    f.state.stream = async function* (id, { signal }) {
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    };
    const controller = new AbortController();
    const r = await request(f, 'stream-1', controller.signal);
    assert.equal(r.status, 200);
    await new Promise(resolve => setTimeout(resolve, 10));
    controller.abort();
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(f.calls.signal?.aborted, true);
    assert.equal(f.calls.unsubscribe, 1);
  });

  await t.test('9 post-header stream error emits code-only error and server remains usable', async t => {
    const f = await fixture(t);
    f.state.streamError = Object.assign(new Error('secret detail'), { code: 'STREAM_FAILED' });
    const r = await request(f);
    assert.equal(r.status, 200);
    const body = await r.text();
    assert.ok(body.includes('event: error'));
    assert.ok(body.includes('STREAM_FAILED'));
    assert.ok(!body.includes('secret detail'));
    f.state.streamError = null;
    const next = await request(f);
    assert.equal(next.status, 200);
    await next.text();
  });

  await t.test('10 generic server catch does not write a second HTTP response after headers', async t => {
    const f = await fixture(t);
    f.routes.taskStream = async (req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
      res.flushHeaders();
      throw new Error('forced handler failure after headers');
    };
    const unhandled = [];
    const onUnhandled = reason => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const r = await request(f);
      assert.equal(r.status, 200);
      await assert.rejects(() => r.text(), /terminated|aborted|socket|closed/i);
      assert.equal(f.server.listening, true);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(unhandled.some(error => error?.code === 'ERR_HTTP_HEADERS_SENT'), false);
      const next = await fetch(f.origin + '/owner/chat/stream-1/response', { headers: { Cookie: f.cookie } });
      assert.equal(next.status, 200);
    } finally {
      process.removeListener('unhandledRejection', onUnhandled);
    }
  });

  await t.test('11 sixth connection is 429 and a released slot can be reused', async t => {
    const f = await fixture(t);
    f.state.stream = async function* (id, { signal }) {
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    };
    const controllers = Array.from({ length: 6 }, () => new AbortController());
    const firstFive = [];
    for (let i = 0; i < 5; i++) {
      firstFive.push(await request(f, 'stream-1', controllers[i].signal));
      assert.equal(firstFive[i].status, 200);
    }
    const sixth = await request(f, 'stream-1', controllers[5].signal);
    assert.equal(sixth.status, 429);
    assert.match(sixth.headers.get('content-type') || '', /^application\\/json/i);
    assert.doesNotMatch(sixth.headers.get('content-type') || '', /text\\/event-stream/i);
    assert.deepEqual(await sixth.json(), { ok: false, code: 'OWNER_CHAT_STREAM_LIMIT_REACHED' });
    controllers[0].abort();
    await new Promise(resolve => setTimeout(resolve, 30));
    const seventh = await request(f, 'stream-1', controllers[5].signal);
    assert.equal(seventh.status, 200);
    controllers.slice(1).forEach(c => c.abort());
    await Promise.all(firstFive.map(r => r.body.cancel().catch(() => {})));
    await seventh.body.cancel().catch(() => {});
  });

  await t.test('12 maximum age emits timeout and frees the connection slot', async t => {
    const f = await fixture(t);
    f.service.runtime.ownerChatSseMaxAgeMs = 30;
    f.state.stream = async function* (id, { signal }) {
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    };
    const r = await request(f);
    assert.equal(r.status, 200);
    const body = await r.text();
    assert.ok(body.includes('event: timeout'));
    assert.equal(f.calls.unsubscribe, 1);
  });

  await t.test('13 heartbeat sends keep-alive comments', async t => {
    const f = await fixture(t);
    f.state.stream = async function* (id, { signal }) {
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    };
    const controller = new AbortController();
    const r = await request(f, 'stream-1', controller.signal);
    assert.equal(r.status, 200);
    const reader = r.body.getReader();
    const body = await readUntil(reader, ': keep-alive');
    assert.ok(body.includes(': keep-alive'));
    controller.abort();
    await reader.cancel().catch(() => {});
  });

  await t.test('14 owner B cannot join owner A active stream through the same service and route instance', async t => {
    const ownerA = await fixture(t, 'owner-a');
    ownerA.service.getExecutionStatus = async (id, options) => {
      ownerA.calls.status++;
      return options?.persistencePrincipal?.ownerId === 'owner-a'
        ? { executionId: id, status: 'completed' }
        : null;
    };
    ownerA.state.stream = async function* (id, { signal }) {
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    };
    const ownerB = await sharedOwnerFixture(t, ownerA, 'owner-b');
    const controller = new AbortController();
    const allowed = await request(ownerA, 'stream-1', controller.signal);
    assert.equal(allowed.status, 200);
    const denied = await request(ownerB);
    assert.equal(denied.status, 404);
    assert.match(denied.headers.get('content-type') || '', /^application\\/json/i);
    assert.equal(ownerA.calls.subscribe, 1);
    assert.equal(ownerA.calls.stream, 1);
    controller.abort();
    await allowed.body.cancel().catch(() => {});
  });

  await t.test('15 final answer callback is once-only and its failure does not break SSE', async t => {
    const f = await fixture(t);
    f.state.finalError = new Error('storage unavailable');
    f.state.stream = async function* () { yield { type: 'final', text: 'saved answer' }; };
    const r = await request(f);
    assert.equal(r.status, 200);
    assert.ok((await r.text()).includes('event: final'));
    assert.equal(f.calls.final, 1);
  });

  await t.test('16 existing execution events SSE endpoint remains available', async t => {
    const f = await fixture(t);
    const controller = new AbortController();
    const r = await fetch(f.origin + '/executions/stream-1/events', {
      headers: { Cookie: f.cookie },
      signal: controller.signal
    });
    assert.equal(r.status, 200);
    assert.ok(r.headers.get('content-type').includes('text/event-stream'));
    controller.abort();
    await r.body.cancel().catch(() => {});
  });
  await t.test('17 malformed and overlong execution ids return JSON 404 before SSE subscription', async t => {
    const f = await fixture(t);
    for (const id of ['x'.repeat(201), 'a.b']) {
      const r = await request(f, id);
      assert.equal(r.status, 404);
      assert.match(r.headers.get('content-type') || '', /^application\\/json/i);
      assert.doesNotMatch(r.headers.get('content-type') || '', /text\\/event-stream/i);
      await r.text();
    }
    assert.equal(f.calls.subscribe, 0);
    assert.equal(f.calls.stream, 0);
  });

  await t.test('18 global connection cap rejects connection 51 with JSON 429', async t => {
    const base = await fixture(t, 'global-owner-0');
    base.state.stream = async function* (id, { signal }) {
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    };
    const owners = [base];
    for (let index = 1; index < 11; index += 1) {
      owners.push(await sharedOwnerFixture(t, base, 'global-owner-' + index));
    }
    const controllers = Array.from({ length: 50 }, () => new AbortController());
    const active = [];
    for (let ownerIndex = 0; ownerIndex < owners.length; ownerIndex += 1) {
      for (let slot = 0; slot < 5; slot += 1) {
        const response = await request(owners[ownerIndex], 'stream-1', controllers[active.length].signal);
        assert.equal(response.status, 200);
        active.push(response);
      }
    }
    const overflow = await request(owners[10]);
    assert.equal(overflow.status, 429);
    assert.match(overflow.headers.get('content-type') || '', /^application\\/json/i);
    assert.doesNotMatch(overflow.headers.get('content-type') || '', /text\\/event-stream/i);
    assert.deepEqual(await overflow.json(), { ok: false, code: 'OWNER_CHAT_STREAM_LIMIT_REACHED' });
    controllers.forEach(controller => controller.abort());
    await Promise.all(active.map(response => response.body.cancel().catch(() => {})));
  });

});
