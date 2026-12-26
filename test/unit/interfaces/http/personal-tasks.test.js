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

function taskTraffic() {
  const { createTaskAdmission } = require('../../../../src/interfaces/http/task-admission');
  let now = 0,
    session = 0;
  const gate = createTaskAdmission({ clock: () => now });
  const take = (userId, tenantId = 'one') =>
    gate.take(
      createPersistencePrincipal({
        userId,
        tenantId,
        role: 'user',
        sessionId: 'verified-' + ++session
      })
    );
  const read = (...args) => {
    const result = take(...args);
    result.release?.();
    return result.retryAfter;
  };
  return {
    gate,
    take,
    read,
    at: (value) => {
      now = value;
    }
  };
}

test('a quiet account can claim the first free concurrency slot across sessions and tenants', () => {
  const { take, read, at, gate } = taskTraffic();
  const held = Array.from({ length: 24 }, (_, i) => take('busy' + (i % 6)));
  assert.ok(held.every((entry) => entry.release));
  assert.equal(read('busy0'), 1); // A new session does not escape the same account's cap.
  assert.equal(read('new', 'two'), 1);
  for (let i = 0; i < 1000; i++) assert.equal(read('competing' + i), 1);
  assert.equal(gate.size(), 6);
  held[0].release();
  assert.equal(read('busy0'), 1);
  assert.equal(read('new', 'one'), 1);
  at(1000);
  assert.equal(read('new', 'two'), undefined);
  assert.equal(read('busy0'), undefined);
  held.forEach((entry) => entry.release());
});

test('the next rolling-window slot is available to the first unserved account', () => {
  const { read, at } = taskTraffic();
  assert.equal(read('busy0'), undefined);
  at(1200);
  for (let i = 1; i < 120; i++) assert.equal(read('busy' + (i % 12)), undefined);
  assert.equal(read('quiet'), 9);
  assert.equal(read('second'), 10); // The second slot opens at 11.2s.
  at(10000);
  assert.equal(read('busy0'), 2); // Round the 1.2s until the next slot up.
  at(10200);
  assert.equal(read('quiet'), undefined);
  assert.equal(read('busy0'), 1);
  at(11200);
  assert.equal(read('busy0'), undefined);
});

test('unused retry priority expires, cannot be extended by refusals and does not reserve spare capacity', () => {
  const { read, take, at } = taskTraffic();
  const held = Array.from({ length: 24 }, (_, i) => take('load' + (i % 6)));
  assert.equal(read('silent'), 1);
  at(900);
  assert.equal(read('silent'), 1);
  held[1].release();
  held[0].release();
  const spare = take('load1');
  assert.equal(typeof spare.release, 'function');
  assert.equal(read('load0'), 1);
  at(2000);
  assert.equal(read('load0'), undefined);
  spare.release();
  held.forEach((entry) => entry.release());
});

test('only one newly available registry entry is reserved, across 1,000 competing accounts', () => {
  const { read, at, gate } = taskTraffic();
  assert.equal(read('oldest'), undefined);
  at(1200);
  for (let i = 1; i < 64; i++) assert.equal(read('active' + i), undefined);
  assert.equal(read('quiet'), 9);
  for (let i = 0; i < 1000; i++) assert.ok(read('late' + i) > 0);
  at(10000);
  assert.ok(read('late0') > 0);
  assert.equal(gate.size(), 63);
  assert.equal(read('active1'), undefined);
  at(10200);
  assert.equal(read('quiet'), undefined);
  assert.equal(gate.size(), 64);
  at(11200);
  assert.equal(read('late0'), undefined);
});

test(
  'HTTP task reads rejected during contention make zero downstream calls and reveal no account data',
  {
    timeout: 15000
  },
  async (t) => {
    const pending = [];
    const full = Promise.withResolvers();
    let calls = 0;
    const server = createServer({
      memoryRoutes: {},
      callerScopedTaskReads: true,
      tenantId: 'local',
      ownerAuth: { enabled: true, authenticate: () => null },
      userSessionResolver(req) {
        const id = /^orient_user_session=(load[0-5]|quiet)-([0-9]+)$/.exec(req.headers.cookie);
        return id && { userId: id[1], sessionId: id[1] + '-' + id[2] };
      },
      agentRoutes: {
        async tasks(req, res) {
          calls++;
          if (calls <= 24)
            await new Promise((resolve) => {
              pending.push(resolve);
              if (pending.length === 24) full.resolve();
            });
          res.writeHead(200);
          res.end();
        }
      }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => {
      for (const release of pending) release();
      server.closeAllConnections();
      server.close();
    });
    const base = 'http://127.0.0.1:' + server.address().port + '/user/chat/';
    const client = async (id) => {
      const Cookie = 'orient_user_session=' + id;
      const { sessionTag } = await (await fetch(base + 'session', { headers: { Cookie } })).json();
      return () => fetch(base + 'tasks', { headers: { Cookie, 'X-Orient-User-Chat-Session': sessionTag } });
    };
    const busy = await Promise.all(Array.from({ length: 24 }, (_, i) => client('load' + (i % 6) + '-' + i)));
    const quiet = await client('quiet-1'),
      otherSession = await client('quiet-2');
    const held = busy.map((read) => read());
    await full.promise;
    const denied = async (read) => {
      const response = await read();
      assert.equal(response.status, 429);
      assert.equal(response.headers.get('retry-after'), '1');
      assert.deepEqual(await response.json(), { code: 'TASK_READ_LIMIT' });
      assert.equal(calls, 24);
    };
    await denied(quiet);
    const released = Promise.race(held);
    pending.shift()();
    assert.equal((await released).status, 200);
    for (let i = 0; i < 6; i++) await denied(busy[i]);
    assert.equal((await otherSession()).status, 200);
    assert.equal(calls, 25);
    for (const release of pending.splice(0)) release();
    assert.ok((await Promise.all(held)).every((response) => response.status === 200));
  }
);
