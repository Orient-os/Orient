'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const createServer = require('../../../../src/interfaces/http/server');
const { createPersistencePrincipal } = require('../../../../src/core/security/persistence-principal');

test('task admission rejects invalid reads and bursts without downstream reads and separates users', async (t) => {
  let calls = 0;
  const server = createServer({
    memoryRoutes: {},
    callerScopedTaskReads: true,
    tenantId: 'local',
    ownerAuth: { enabled: true, authenticate: () => null },
    userSessionResolver(req) {
      const id = /^orient_user_session=(a1|a2|b1)$/.exec(req.headers.cookie)?.[1];
      return id ? { userId: id[0], sessionId: id } : null;
    },
    agentRoutes: {
      tasks(req, res, p) {
        assert.equal(p.role, 'user');
        calls++;
        res.writeHead(200);
        res.end(p.userId);
      }
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = 'http://127.0.0.1:' + server.address().port + '/user/chat/';
  const client = async (value) => {
    const Cookie = 'orient_user_session=' + value;
    const { sessionTag } = await (await fetch(origin + 'session', { headers: { Cookie } })).json();
    return (suffix = '', tag = sessionTag) =>
      fetch(origin + 'tasks' + suffix, { headers: { Cookie, 'X-Orient-User-Chat-Session': tag } });
  };
  const a = await client('a1'),
    a2 = await client('a2'),
    b = await client('b1');
  assert.equal((await a('', '0'.repeat(64))).status, 401);
  for (const suffix of [
    '?offset=-1',
    '?limit=1000',
    '?limit=2&limit=3',
    '?limit=1e1',
    '?offset=10001',
    '?x=1',
    '?offset=0&offset=9'
  ]) {
    assert.equal((await a(suffix)).status, 400, suffix);
  }
  assert.equal(calls, 0);
  const results = await Promise.all(Array.from({ length: 15 }, () => a('?limit=20&offset=0')));
  assert.equal(results.filter((r) => r.status === 200).length, 12);
  assert.equal(results.filter((r) => r.status === 429).length, 3);
  const blocked = await a2();
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers.get('retry-after')) > 0);
  assert.equal(calls, 12);
  assert.equal(await (await b()).text(), 'b');
  assert.equal(calls, 13);
});

test('bounded verified registry, independent tenant, rolling recovery, concurrency and restart', () => {
  const { createTaskAdmission } = require('../../../../src/interfaces/http/task-admission');
  let now = 0;
  const fresh = () => createTaskAdmission({ clock: () => now });
  const gate = fresh();
  const p = (userId, tenantId = 'local', role = 'user') =>
    createPersistencePrincipal({ userId, tenantId, role, sessionId: 's' });
  const hit = (g, id, tenant) => {
    const a = g.take(p(id, tenant));
    a.release?.();
    return a.retryAfter;
  };
  assert.throws(() => gate.take({ userId: 'x' }));
  assert.throws(() => gate.take(p('x', 'local', 'owner')));
  const inFlight = Array.from({ length: 4 }, () => gate.take(p('a')));
  assert.equal(hit(gate, 'a'), 1);
  inFlight.forEach((r) => {
    r.release();
    r.release();
  });
  for (let i = 0; i < 8; i++) assert.equal(hit(gate, 'a'), undefined);
  assert.equal(hit(gate, 'a'), 10);
  assert.equal(hit(gate, 'a', 'other'), undefined);
  assert.equal(hit(fresh(), 'a'), undefined);
  now = 9001;
  assert.equal(hit(gate, 'a'), 1);
  now = 10000;
  assert.equal(hit(gate, 'a'), undefined);
  for (let i = 0; i < 63; i++) assert.equal(hit(gate, 'key' + i), undefined);
  for (let i = 0; i < 1000; i++) assert.equal(hit(gate, 'extra' + i), 10);
  assert.equal(gate.size(), 64);
  now += 10000;
  assert.equal(hit(gate, 'new'), undefined);
  assert.equal(gate.size(), 1);
  const global = fresh();
  for (let i = 0; i < 120; i++) assert.equal(hit(global, 'user' + (i % 12)), undefined);
  assert.equal(hit(global, 'unused'), 10);
  const busy = fresh();
  const occupied = Array.from({ length: 24 }, (_, i) => busy.take(p('worker' + i)));
  assert.equal(hit(busy, 'other'), 1);
  occupied.forEach((o) => o.release());
  assert.equal(hit(busy, 'other'), undefined);
});
