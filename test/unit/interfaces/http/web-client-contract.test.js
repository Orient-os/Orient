/**
 * Contract checks for the shipped ORIENT web surfaces.
 *
 * These checks intentionally use Node's built-in test runner so the project
 * does not need a browser dependency or a paid service just to validate the
 * static client contract. They complement (not replace) browser/device tests.
 */
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');
const createServer = require('../../../../src/interfaces/http/server');
const OwnerAuthService = require('../../../../src/core/security/owner-auth-service');

const root = path.resolve(__dirname, '../../../..');
const read = (relativePath) => fs.readFileSync(path.join(root, relativePath), 'utf8');

const brand = read('website/index.html');
const dashboard = read('src/interfaces/http/dashboard.html');
const publicDashboard = read('website/dashboard.html');
const ownerDashboard = read('src/interfaces/http/owner-dashboard.html');
const chat = read('src/interfaces/http/chat.html');
const workbench = read('src/interfaces/http/workbench.html');
const ownerConsole = read('src/interfaces/http/owner-dashboard.html');
const ownerScript = read('src/interfaces/http/owner-dashboard.js');
const server = read('src/interfaces/http/server.js');

test('brand website has mobile metadata, bilingual content, and motion accessibility', () => {
  assert.match(brand, /<meta name="viewport" content="width=device-width, initial-scale=1">/);
  assert.match(brand, /data-en=/);
  assert.match(brand, /data-ar=/);
  assert.match(brand, /prefers-reduced-motion:\s*reduce/);
  assert.match(brand, /id="lang"/);
  assert.match(brand, /document\.documentElement\.dir=ar\?'rtl':'ltr'/);
});

test('brand navigation targets real sections in the document', () => {
  const ids = new Set([...brand.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]));
  const anchors = [...brand.matchAll(/href="#([^"]+)"/g)].map((match) => match[1]);
  assert.ok(anchors.length > 0, 'expected in-page navigation links');
  for (const anchor of anchors) {
    assert.ok(ids.has(anchor), `navigation target #${anchor} must exist`);
  }
  assert.match(brand, /^.*https:\/\/github\.com\/Orient-os\/Orient(?:\/|["']).*$/m);
});

test('operational dashboard is responsive and exposes real runtime controls', () => {
  assert.match(dashboard, /<meta name="viewport"/);
  assert.match(dashboard, /@media/);
  assert.match(dashboard, /prefers-reduced-motion:\s*reduce/);
  assert.match(dashboard, /\/agent/);
  assert.match(dashboard, /\/executions/);
  assert.match(dashboard, /\/approvals\/pending/);
  assert.match(dashboard, /href="\/owner"/);
  assert.match(dashboard, /id="healthText" role="status" aria-live="polite"/);
  assert.match(dashboard, /\.status\{[^}]*flex-wrap:wrap/,
    'status text and owner link must wrap instead of overflowing narrow mobile viewports');
  assert.match(server, /requestUrl\.pathname === '\/owner'/);
  assert.match(dashboard, /EventSource|text\/event-stream|addEventListener\(['"]message['"]/);
  assert.doesNotMatch(dashboard, /<script[^>]+src=["']https?:\/\//i,
    'dashboard scripts must remain same-origin; no third-party script CDN');
});

test('owner console keeps password/session handling out of browser storage', () => {
  assert.match(ownerConsole, /id="login-form"/);
  assert.match(ownerConsole, /id="logout"/);
  assert.match(ownerConsole, /name="password"|id="password"/);
  assert.match(ownerScript, /credentials:\s*'same-origin'/);
  assert.match(ownerScript, /X-ORIENT-CSRF/);
  // Only the approved non-credential approval/execution identity lock may use session storage.
  const identityStorageCalls = [
    'sessionStorage.getItem(unconfirmedStorage)',
    'sessionStorage.setItem(unconfirmedStorage, JSON.stringify([...unconfirmedApprovals]))'
  ];
  assert.match(ownerScript, /const unconfirmedStorage = 'orient\.approvals\.unconfirmed\.v1'/);
  let remaining = ownerScript;
  for (const call of identityStorageCalls) {
    assert.equal(remaining.split(call).length, 2, 'only one audited identity storage call is allowed');
    remaining = remaining.replace(call, '');
  }
  assert.doesNotMatch(remaining, /localStorage|sessionStorage/);
  assert.match(server, /HttpOnly; SameSite=Strict/);
  assert.match(server, /OWNER_CSRF_REJECTED/);
});

test('remote operational routes stay behind the owner-session boundary', () => {
  assert.match(server, /if \(ownerAuth\)/);
  assert.match(server, /OWNER_AUTH_REQUIRED/);
  assert.match(server, /OWNER_ORIGIN_REJECTED/);
  assert.match(server, /OWNER_CSRF_REJECTED/);
});


test('owner-session guard is evaluated before operational API dispatch', () => {
  // Match the operational guard itself, not the separate owner page gate or
  // earlier task path classification. A route match is not a dispatch.
  const guard = server.indexOf('if (ownerAuth)', server.indexOf('const taskReadPrincipal ='));
  assert.ok(guard >= 0, 'operational owner-session guard must exist');
  const guardEnd = server.indexOf("if (req.method === 'POST' && requestUrl.pathname === '/api/v1/tasks')", guard);
  assert.ok(guardEnd > guard, 'operational routes must follow the shared guard');
  const guardBody = server.slice(guard, guardEnd);
  assert.match(guardBody, /if \(!ownerSession && !callerTaskPrincipal\)[\s\S]*OWNER_AUTH_REQUIRED[\s\S]*return;/);
  assert.match(guardBody, /if \(ownerSession && typeof ownerAuth.status[\s\S]*OWNER_PASSWORD_CHANGE_REQUIRED[\s\S]*return;/);
  assert.match(guardBody, /!isSameOrigin\(req\)[\s\S]*OWNER_ORIGIN_REJECTED[\s\S]*return;/);
  assert.match(guardBody, /!ownerAuth.verifyCsrf\(ownerSession, csrfToken\)[\s\S]*OWNER_CSRF_REJECTED[\s\S]*return;/);
  for (const call of [
    'tasksRoutes.createTask(', 'tasksRoutes.listTasks(', 'tasksRoutes.taskEvents(', 'tasksRoutes.task(',
    'runtimeApiRoutes.dashboard(', 'runtimeApiRoutes.memoryHome(', 'runtimeApiRoutes.memoryAdd(',
    'runtimeApiRoutes.memoryDelete(', 'runtimeApiRoutes.events(', 'runtimeApiRoutes.executions(',
    'runtimeApiRoutes.pendingApprovals(', 'runtimeApiRoutes.status(', 'runtimeApiRoutes.approvals(',
    'runtimeApiRoutes.cancel(', 'runtimeApiRoutes.resume(', 'runtimeApiRoutes.execute('
  ]) {
    assert.equal(server.split(call).length, 2, call + ' must have exactly one root dispatch');
    assert.ok(server.indexOf(call) > guardEnd, call + ' must remain behind the full guard');
  }
  // Path classification must remain exact; it does not authorize execution.
  assert.match(server, /const v1TaskPrefix = '\/api\/v1\/tasks\/'/);
  assert.match(server, /const callerTaskPrincipal = callerScopedTaskReads && isTaskRead \? userPersistencePrincipal : null/);
});

const operationalRoutes = [
  ['POST', '/api/v1/tasks', 'createTask'],
  ['GET', '/api/v1/tasks', 'tasks'],
  ['GET', '/api/v1/tasks/task-one', 'task'],
  ['GET', '/api/v1/tasks/task-one/events', 'taskEvents'],
  ['GET', '/executions', 'executions'],
  ['GET', '/executions/task-one', 'status'],
  ['GET', '/executions/task-one/events', 'events'],
  ['GET', '/executions/task-one/approvals', 'approvals'],
  ['GET', '/approvals/pending', 'pendingApprovals'],
  ['POST', '/executions/task-one/cancel', 'cancel'],
  ['POST', '/executions/task-one/resume', 'resume'],
  ['POST', '/agent', 'execute'],
  ['GET', '/memory', 'home'],
  ['POST', '/memory/add', 'add'],
  ['POST', '/memory/delete', 'delete']
];

test('execution status, event-stream, approval, cancel, and resume routes stay behind owner authentication', async t => {
  const calls = [];
  const audit = [];
  const route = name => (req, res) => {
    calls.push({ name, principal: req.persistencePrincipal });
    res.writeHead(204).end();
  };
  const agentRoutes = Object.fromEntries(operationalRoutes.slice(0, 12).map(([, , name]) => [name, route(name)]));
  const memoryRoutes = Object.fromEntries(operationalRoutes.slice(12).map(([, , name]) => [name, route(name)]));
  const password = ['temporary', 'owner', 'dispatch', 'fixture'].join('-');
  const ownerAuth = new OwnerAuthService({ password });
  const login = await ownerAuth.login({ password });
  assert.equal(login.ok, true);
  const listener = createServer({
    ownerAuth, agentRoutes, memoryRoutes,
    websiteHandler: route('unexpected-website'),
    accessAudit: { record: event => audit.push(event) }
  });
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  t.after(() => new Promise(resolve => listener.close(resolve)));
  const base = 'http://127.0.0.1:' + listener.address().port;
  const ownerHeaders = { Cookie: 'orient_owner_session=' + login.token, Origin: base, 'X-ORIENT-CSRF': login.csrfToken };
  async function request(method, pathname, headers = {}) {
    return fetch(base + pathname, {
      method, headers: { ...headers, ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}) },
      ...(method === 'POST' ? { body: '{}' } : {}), redirect: 'manual'
    });
  }
  for (const [method, pathname, name] of operationalRoutes) {
    const before = calls.length;
    const denied = await request(method, pathname);
    assert.equal(denied.status, 401, pathname);
    assert.equal((await denied.json()).code, 'OWNER_AUTH_REQUIRED', pathname);
    assert.equal(calls.length, before, 'unauthenticated request dispatched: ' + pathname);
    if (method === 'POST') {
      const wrongOrigin = await request(method, pathname, { ...ownerHeaders, Origin: 'https://unrelated.example' });
      assert.equal(wrongOrigin.status, 403, pathname);
      assert.equal((await wrongOrigin.json()).code, 'OWNER_ORIGIN_REJECTED', pathname);
      assert.equal(calls.length, before, 'foreign origin dispatched: ' + pathname);
      const wrongCsrf = await request(method, pathname, { ...ownerHeaders, 'X-ORIENT-CSRF': 'invalid' });
      assert.equal(wrongCsrf.status, 403, pathname);
      assert.equal((await wrongCsrf.json()).code, 'OWNER_CSRF_REJECTED', pathname);
      assert.equal(calls.length, before, 'invalid CSRF dispatched: ' + pathname);
    }
    const accepted = await request(method, pathname, ownerHeaders);
    assert.equal(accepted.status, 204, pathname);
    await accepted.arrayBuffer();
    assert.equal(calls.length, before + 1, 'authorized route did not dispatch exactly once: ' + pathname);
    assert.equal(calls.at(-1).name, name, pathname);
    assert.equal(calls.at(-1).principal.role, 'owner', pathname);
    assert.equal(calls.at(-1).principal.sessionId, ownerAuth.authenticate(login.token).sessionId, pathname);
  }
  // Owner API is separate from the general runtime gate, and must not fall
  // through to a runtime handler or website handler on rejection.
  for (const pathname of ['/owner/session', '/owner/metrics', '/owner/chat/history', '/owner/approvals']) {
    const before = calls.length;
    const denied = await request('GET', pathname);
    assert.equal(denied.status, 401, pathname);
    assert.equal((await denied.json()).code, 'OWNER_AUTH_REQUIRED', pathname);
    assert.equal(calls.length, before, pathname);
  }
  const pageDenied = await request('GET', '/owner');
  assert.equal(pageDenied.status, 302);
  assert.equal(pageDenied.headers.get('location'), '/auth?mode=owner');
  await pageDenied.arrayBuffer();
  const pageAccepted = await request('GET', '/owner', ownerHeaders);
  assert.equal(pageAccepted.status, 200);
  assert.match(pageAccepted.headers.get('content-type'), /^text\/html/);
  assert.match(await pageAccepted.text(), /id="login-form"/);
  assert.equal(calls.some(call => call.name === 'unexpected-website'), false);
  assert.ok(audit.some(event => event.authenticationOutcome === 'unauthenticated'));
  assert.ok(audit.some(event => event.authenticationOutcome === 'csrf_rejected'));
  assert.ok(audit.some(event => event.authenticationOutcome === 'authenticated'));
});

test('authenticated scoped readers reach only the three GET task handlers', async t => {
  const calls = [];
  const userSession = { userId: 'reader-fixture', sessionId: 'reader-session' };
  const route = name => (req, res) => {
    calls.push({ name, principal: req.persistencePrincipal });
    res.writeHead(204).end();
  };
  const agentRoutes = Object.fromEntries(operationalRoutes.slice(0, 12).map(([, , name]) => [name, route(name)]));
  const memoryRoutes = Object.fromEntries(operationalRoutes.slice(12).map(([, , name]) => [name, route(name)]));
  const listener = createServer({
    ownerAuth: new OwnerAuthService({ password: ['temporary', 'owner', 'scoped', 'fixture'].join('-') }),
    userSessionResolver: req => req.headers.cookie === 'orient_user_session=reader-fixture' ? userSession : null,
    callerScopedTaskReads: true, agentRoutes, memoryRoutes
  });
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  t.after(() => new Promise(resolve => listener.close(resolve)));
  const base = 'http://127.0.0.1:' + listener.address().port;
  const allowed = new Set(['tasks', 'task', 'taskEvents']);
  for (const [method, pathname, name] of operationalRoutes) {
    const before = calls.length;
    const response = await fetch(base + pathname, {
      method, headers: { Cookie: 'orient_user_session=reader-fixture', Origin: base,
        ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}) },
      ...(method === 'POST' ? { body: '{}' } : {}), redirect: 'manual'
    });
    if (allowed.has(name)) {
      assert.equal(response.status, 204, pathname);
      await response.arrayBuffer();
      assert.equal(calls.length, before + 1, pathname);
      assert.equal(calls.at(-1).name, name, pathname);
      assert.equal(calls.at(-1).principal.role, 'user', pathname);
      assert.equal(calls.at(-1).principal.userId, userSession.userId, pathname);
      assert.equal(calls.at(-1).principal.sessionId, userSession.sessionId, pathname);
    } else {
      assert.equal(response.status, 401, pathname);
      assert.equal((await response.json()).code, 'OWNER_AUTH_REQUIRED', pathname);
      assert.equal(calls.length, before, pathname);
    }
  }
  const ownerApi = await fetch(base + '/owner/session', { headers: { Cookie: 'orient_user_session=reader-fixture' } });
  assert.equal(ownerApi.status, 401);
  assert.equal((await ownerApi.json()).code, 'OWNER_AUTH_REQUIRED');
});

test('WebGL renderer degrades safely and bounds work on mobile devices', () => {
  const renderer = read('src/interfaces/http/command-scene.js');
  assert.match(renderer, /getContext\('webgl'/, 'renderer must use the supported WebGL fallback path');
  assert.match(renderer, /if \(!gl\) \{ useFallback\(\); return; \}/,
    'unavailable WebGL must switch to the CSS fallback');
  assert.match(renderer, /webglcontextlost/,
    'a context loss after initialization must stop rendering and reveal the fallback');
  assert.match(renderer, /eventNodes\.length > 6/,
    'the rendered execution graph must stay bounded to six event nodes');
  assert.match(renderer, /Math\.min\(window\.devicePixelRatio \|\| 1, 1\.5\)/,
    'device pixel ratio must be capped to reduce mobile GPU cost');
  assert.match(renderer, /document\.hidden/,
    'animation must pause while the page is in the background');
  assert.match(renderer, /prefers-reduced-motion|matchMedia\('\(prefers-reduced-motion: reduce\)'\)/,
    'reduced-motion preference must be respected');
});


test('web application brand surfaces use the shared ORIENT logo asset', () => {
  for (const [name, html] of [
    ['dashboard', dashboard],
    ['public dashboard', publicDashboard],
    ['owner dashboard', ownerDashboard],
    ['chat', chat],
    ['workbench', workbench]
  ]) {
    assert.match(html, /src="\/assets\/orient-logo\.svg"/, name);
    assert.match(html, /alt="" aria-hidden="true"/, name);
  }
});
