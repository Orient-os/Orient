'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const createServer = require('../../../../src/interfaces/http/server');

for (const enabled of [true, false]) {
  test('user-chat has an explicit session-bound read-only gate (' + enabled + ')', async t => {
    const reads = [];
    const server = createServer({
      memoryRoutes: {},
      agentRoutes: {
        tasks(req, res, principal) {
          reads.push(principal);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ items: [] }));
        },
        createTask() { assert.fail('user task creation'); }
      },
      ownerAuth: { enabled: true, authenticate: token => token === 'owner' ? { sessionId: 'owner-session' } : null,
        status: () => ({ passwordChangeRequired: false }) },
      callerScopedTaskReads: enabled,
      userSessionResolver(req) {
        const token = /orient_user_session=(a|b)(?:;|$)/.exec(req.headers.cookie || '')?.[1];
        return token ? { userId: 'user-' + token, sessionId: 'session-' + token } : null;
      },
      tenantId: 'tenant-from-server'
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise(resolve => server.close(resolve)));
    const origin = 'http://127.0.0.1:' + server.address().port;
    const request = (route, cookie = '', tag, method = 'GET') => fetch(origin + route, {
      method, redirect: 'manual', headers: { Cookie: cookie, ...(tag ? { 'X-Orient-User-Chat-Session': tag } : {}) }
    });
    const a = 'orient_user_session=a', b = 'orient_user_session=b', owner = 'orient_owner_session=owner';
    assert.equal((await request('/user/chat/session', a)).status, enabled ? 200 : 404);
    if (!enabled) {
      assert.equal((await request('/user/chat', a)).status, 404);
      assert.equal((await request('/user/chat/tasks', a)).status, 404);
      assert.equal(reads.length, 0);
      return;
    }
    for (const cookie of ['', owner, a + '; ' + owner, a + '; ' + b, a + '; orient_owner_session=invalid']) {
      for (const endpoint of ['/user/chat', '/user/chat.js', '/user/chat/session', '/user/chat/tasks']) {
        assert.equal((await request(endpoint, cookie)).status, 401, endpoint);
      }
    }
    const html = await request('/user/chat', a);
    assert.equal(html.status, 200);
    assert.match(html.headers.get('cache-control'), /no-store/);
    assert.match(await html.text(), /\/user\/chat\.js/);
    const session = await request('/user/chat/session', a);
    assert.match(session.headers.get('cache-control'), /no-store/);
    const { sessionTag } = await session.json();
    assert.match(sessionTag, /^[a-f0-9]{64}$/);
    assert.notEqual(sessionTag, 'session-a');
    assert.notEqual((await (await request('/user/chat/session', b)).json()).sessionTag, sessionTag);
    for (const [cookie, tag, method] of [[a, undefined, 'GET'], [b, sessionTag, 'GET'], [a, 'forged', 'GET'], [a, sessionTag, 'POST']]) {
      assert.equal((await request('/user/chat/tasks', cookie, tag, method)).status, method === 'POST' ? 405 : 401);
    }
    assert.equal(reads.length, 0, 'rejected requests must not read downstream');
    const result = await request('/user/chat/tasks?userId=user-b&role=owner', a, sessionTag);
    assert.equal(result.status, 200);
    assert.equal(reads.length, 1);
    assert.deepEqual({ tenantId: reads[0].tenantId, userId: reads[0].userId, role: reads[0].role },
      { tenantId: 'tenant-from-server', userId: 'user-a', role: 'user' });
    assert.equal((await request('/api/v1/tasks', a, sessionTag, 'POST')).status, 401);
    assert.equal((await request('/owner/chat/history', a)).status, 401);
    assert.equal(reads.length, 1);
  });
}
