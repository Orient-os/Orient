'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const OwnerIdentityService = require('../../../../src/core/security/owner-identity-service');
const OwnerIdentityRuntimeAdapter = require('../../../../src/core/security/owner-identity-runtime-adapter');
const { createOwnerServer } = require('../../../../server');

// This HTTP fixture owns its temporary directory and exercises the identity
// lifecycle independently of host UID mapping. Storage safety has its own tests.
class FixtureOwnerIdentity extends OwnerIdentityService {
  prepareStateDirectory() {}
}
const createServer = require('../../../../src/interfaces/http/server');
const BrowserRuntimeGateway = require('../../../../src/interfaces/http/browser-runtime-gateway');
const OwnerAuthService = require('../../../../src/core/security/owner-auth-service');
const { assertLocalHttpHost } = require('../../../../src/core/config/local-bind-policy');

const { createPersistencePrincipal } = require('../../../../src/core/security/persistence-principal');
const principal = createPersistencePrincipal({ tenantId: 'local', userId: 'owner', role: 'owner', sessionId: 'local-owner' });
const USER_A_CSRF = 'a'.repeat(43);
const USER_B_CSRF = 'b'.repeat(43);

const WEBSITE_ORIGIN = 'https://orient.example';
const OWNER_PASSWORD = ['browser-runtime', 'owner', 'fixture'].join('-');

async function fixture(t, options = {}) {
  let now = Date.parse('2026-12-18T12:00:00.000Z');
  const auditEvents = [];
  const actionEvents = [];
  const gateway = new BrowserRuntimeGateway({
    allowedOrigin: WEBSITE_ORIGIN,
    apiVersion: 1,
    challengeTtlMs: 60_000,
    pairingTtlMs: 60_000,
    sessionTtlMs: options.sessionTtlMs || 60_000,
    now: () => now
  });
  if (options.missingApiVersion) gateway.apiVersion = null;
  let ownerAuth = new OwnerAuthService({ password: OWNER_PASSWORD });
  let websiteHandler;
  let ownerPassword = OWNER_PASSWORD;
  if (options.persistedOwner) {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-pairing-owner-'));
    t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
    const source = fs.realpathSync(path.resolve(__dirname, '../../../..'));
    const relative = path.relative(source, fs.realpathSync(dataDir));
    assert.ok(path.isAbsolute(relative) || relative.startsWith('..' + path.sep),
      'pairing workspace must be outside the source tree');
    const identity = new FixtureOwnerIdentity({
      stateFile: path.join(dataDir, 'owner.json'),
      bootstrapPassword: OWNER_PASSWORD,
      onPasswordChanged: () => gateway.revokeAccount('local', 'owner', 'owner')
    });
    ownerAuth = new OwnerIdentityRuntimeAdapter({ identity });
    websiteHandler = createOwnerServer({ identity: ownerAuth, dataDir, log() {} }).handler;
    const bootstrap = await ownerAuth.login({ password: OWNER_PASSWORD });
    ownerPassword = 'phase-a-permanent-owner-fixture';
    const changed = await ownerAuth.changePassword({
      token: bootstrap.token, password: ownerPassword, confirmPassword: ownerPassword
    });
    assert.equal(changed.ok, true);
  }
  const server = createServer({
    memoryRoutes: {},
    agentRoutes: {},
    ownerAuth,
    websiteHandler,
    userSessionResolver(req) {
      if (req.headers.cookie === 'orient_user_session=user-a') {
        return { userId: 'user-a', sessionId: 'user-a-session', csrfToken: USER_A_CSRF };
      }
      if (req.headers.cookie === 'orient_user_session=user-b') {
        return { userId: 'user-b', sessionId: 'user-b-session', csrfToken: USER_B_CSRF };
      }
      return null;
    },
    browserRuntimeGateway: options.disabled ? null : gateway,
    browserRuntimeVersion: '1.2.3',
    actionAudit: { async record(event) { actionEvents.push(event); } },
    accessAudit: { async record(event) { auditEvents.push(event); } }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const base = 'http://127.0.0.1:' + server.address().port;
  t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const login = await request(base, '/owner/login', {
    method: 'POST', headers: localHeaders(base), body: json({ password: ownerPassword })
  });
  assert.equal(login.status, 200);
  const ownerHeaders = {
    ...localHeaders(base),
    Cookie: login.headers['set-cookie'][0].split(';', 1)[0],
    'X-ORIENT-CSRF': login.body.csrfToken
  };
  return { gateway, base, ownerHeaders, auditEvents, actionEvents, advance(ms) { now += ms; } };
}

function request(base, pathname, { method = 'GET', headers = {}, body } = {}) {
  const url = new URL(pathname, base);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: url.hostname,
      port: Number(url.port),
      path: url.pathname + url.search,
      method,
      headers
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch {}
        resolve({ status: res.statusCode, headers: res.headers, body: json, text });
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

const json = value => JSON.stringify(value);
const localHeaders = base => ({ Origin: base, 'Content-Type': 'application/json' });
const browserHeaders = base => ({ Origin: WEBSITE_ORIGIN, 'Content-Type': 'application/json' });

async function pairedSession(context) {
  const { base } = context;
  const challenge = await request(base, '/browser-runtime/local/challenge', {
    method: 'POST', headers: context.ownerHeaders, body: '{}'
  });
  assert.equal(challenge.status, 200);
  const pairing = await request(base, '/browser-runtime/pair/request', {
    method: 'POST', headers: browserHeaders(base),
    body: json({ code: challenge.body.code, apiVersion: 1 })
  });
  assert.equal(pairing.status, 202);
  const approved = await request(base, '/browser-runtime/local/approve', {
    method: 'POST', headers: context.ownerHeaders,
    body: json({ requestId: pairing.body.requestId })
  });
  assert.equal(approved.status, 200);
  const completed = await request(base, '/browser-runtime/pair/status', {
    method: 'POST', headers: browserHeaders(base),
    body: json({ requestId: pairing.body.requestId, apiVersion: 1 })
  });
  assert.equal(completed.status, 200);
  return completed.body.token;
}

test('gateway binds only to loopback and rejects public listener hosts', () => {
  assert.equal(assertLocalHttpHost('127.0.0.1'), '127.0.0.1');
  assert.equal(assertLocalHttpHost('localhost'), 'localhost');
  assert.throws(() => assertLocalHttpHost('0.0.0.0'), error => error.code === 'UNSAFE_HTTP_BIND_HOST');
  assert.throws(() => assertLocalHttpHost('192.168.1.20'), error => error.code === 'UNSAFE_HTTP_BIND_HOST');
});

test('gateway rejects foreign origins and Host header rebinding targets', async t => {
  const context = await fixture(t);
  const foreign = await request(context.base, '/browser-runtime/version', {
    headers: { Origin: 'https://evil.example' }
  });
  assert.equal(foreign.status, 403);
  assert.equal(foreign.headers['access-control-allow-origin'], undefined);

  const redirectedHost = await request(context.base, '/browser-runtime/version', {
    headers: { Origin: WEBSITE_ORIGIN, Host: 'attacker.example:' + new URL(context.base).port }
  });
  assert.equal(redirectedHost.status, 403);
  assert.equal(redirectedHost.body.code, 'BROWSER_HOST_REJECTED');

  const forwarded = await request(context.base, '/browser-runtime/version', {
    headers: { Origin: WEBSITE_ORIGIN, 'X-Forwarded-Host': 'orient.example' }
  });
  assert.equal(forwarded.status, 403);
  assert.equal(forwarded.body.code, 'BROWSER_FORWARDING_HEADER_REJECTED');
});

test('gateway answers private-network preflight only for the exact configured website origin', async t => {
  const context = await fixture(t);
  const preflight = await request(context.base, '/browser-runtime/pair/request', {
    method: 'OPTIONS',
    headers: {
      Origin: WEBSITE_ORIGIN,
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'content-type',
      'Access-Control-Request-Private-Network': 'true'
    }
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers['access-control-allow-origin'], WEBSITE_ORIGIN);
  assert.equal(preflight.headers['access-control-allow-private-network'], 'true');
  assert.notEqual(preflight.headers['access-control-allow-origin'], '*');
});

test('the configured website receives the version and incompatible clients are rejected', async t => {
  const context = await fixture(t);
  const version = await request(context.base, '/browser-runtime/version', {
    headers: { Origin: WEBSITE_ORIGIN }
  });
  assert.equal(version.status, 200);
  assert.equal(version.headers['access-control-allow-origin'], WEBSITE_ORIGIN);
  assert.equal(version.body.apiVersion, 1);
  assert.equal(version.body.runtimeVersion, '1.2.3');
  const preflight = await request(context.base, '/browser-runtime/version', {
    method: 'OPTIONS',
    headers: {
      Origin: WEBSITE_ORIGIN,
      'Access-Control-Request-Method': 'GET',
      'Access-Control-Request-Private-Network': 'true'
    }
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers['access-control-allow-origin'], WEBSITE_ORIGIN);
  assert.equal(preflight.headers['access-control-allow-private-network'], 'true');

  const challenge = context.gateway.createChallenge(principal);
  const incompatible = await request(context.base, '/browser-runtime/pair/request', {
    method: 'POST', headers: browserHeaders(context.base),
    body: json({ code: challenge.code, apiVersion: 999 })
  });
  assert.equal(incompatible.status, 426);
  assert.equal(incompatible.body.code, 'BROWSER_VERSION_INCOMPATIBLE');

});

test('external version requests have no CORS or PNA when the Runtime pairing origin is unset', async t => {
  const { base } = await fixture(t, { disabled: true });
  const headers = { Origin: WEBSITE_ORIGIN };
  const get = await request(base, '/browser-runtime/version', { headers });
  const options = await request(base, '/browser-runtime/version', {
    method: 'OPTIONS',
    headers: {
      ...headers,
      'Access-Control-Request-Method': 'GET',
      'Access-Control-Request-Private-Network': 'true'
    }
  });
  const permissionHeaders = response => Object.fromEntries(Object.entries(response.headers).filter(([name]) =>
    ['access-control-allow-origin', 'access-control-allow-private-network'].includes(name)));
  assert.deepEqual({ GET: permissionHeaders(get), OPTIONS: permissionHeaders(options) }, { GET: {}, OPTIONS: {} });
  assert.equal(get.status, 403);
  assert.equal(options.status, 403);
  for (const [route, options] of [
    ['/browser-runtime/pair/request', { method: 'POST', headers: { Origin: WEBSITE_ORIGIN } }],
    ['/browser-runtime/version', { method: 'POST', headers: { Origin: WEBSITE_ORIGIN } }],
    ['/browser-runtime/version', { headers: { Origin: 'https://orient-os.github.io' } }],
    ['/browser-runtime/version', { headers: { Origin: WEBSITE_ORIGIN, Host: 'example.test' } }]
  ]) {
    const rejected = await request(base, route, options);
    assert.equal(rejected.status, 403);
    assert.equal(rejected.headers['access-control-allow-origin'], undefined);
  }
});

test('an unrelated origin gets the same version denial with pairing enabled or disabled', async t => {
  const enabled = await fixture(t);
  const disabled = await fixture(t, { disabled: true });
  for (const method of ['GET', 'OPTIONS']) {
    const options = {
      method,
      headers: {
        Origin: 'https://other.example',
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Private-Network': 'true'
      }
    };
    const rejected = await Promise.all([enabled, disabled].map(({ base }) =>
      request(base, '/browser-runtime/version', options)));
    for (const response of rejected) {
      assert.equal(response.status, 403);
      assert.equal(response.headers['access-control-allow-origin'], undefined);
      assert.equal(response.headers['access-control-allow-private-network'], undefined);
    }
    assert.deepEqual(rejected[0].body, rejected[1].body);
  }
});

test('Runtime UI approval is mandatory and the one-time challenge cannot be replayed', async t => {
  const context = await fixture(t);
  const maliciousLocalAction = await request(context.base, '/browser-runtime/local/challenge', {
    method: 'POST', headers: browserHeaders(context.base), body: '{}'
  });
  assert.equal(maliciousLocalAction.status, 403);

  const methodBypass = await request(context.base, '/browser-runtime/local/challenge', {
    method: 'HEAD',
    headers: { Host: new URL(context.base).host }
  });
  assert.equal(methodBypass.status, 403);

  const readMethodBypass = await request(context.base, '/browser-runtime/local/challenge', {
    method: 'GET',
    headers: { Host: new URL(context.base).host }
  });
  assert.equal(readMethodBypass.status, 403);

  const challenge = await request(context.base, '/browser-runtime/local/challenge', {
    method: 'POST', headers: context.ownerHeaders, body: '{}'
  });
  assert.equal(challenge.status, 200);
  const pairing = await request(context.base, '/browser-runtime/pair/request', {
    method: 'POST', headers: browserHeaders(context.base),
    body: json({ code: challenge.body.code, apiVersion: 1 })
  });
  assert.equal(pairing.status, 202);
  const waiting = await request(context.base, '/browser-runtime/pair/status', {
    method: 'POST', headers: browserHeaders(context.base),
    body: json({ requestId: pairing.body.requestId, apiVersion: 1 })
  });
  assert.equal(waiting.body.status, 'pending');
  const replay = await request(context.base, '/browser-runtime/pair/request', {
    method: 'POST', headers: browserHeaders(context.base),
    body: json({ code: challenge.body.code, apiVersion: 1 })
  });
  assert.equal(replay.status, 401);
  const approved = await request(context.base, '/browser-runtime/local/approve', {
    method: 'POST', headers: context.ownerHeaders,
    body: json({ requestId: pairing.body.requestId })
  });
  assert.equal(approved.status, 200);
  const paired = await request(context.base, '/browser-runtime/pair/status', {
    method: 'POST', headers: browserHeaders(context.base),
    body: json({ requestId: pairing.body.requestId, apiVersion: 1 })
  });
  assert.equal(paired.status, 200);
  assert.equal(paired.body.status, 'paired');
  assert.equal(typeof paired.body.token, 'string');
});

test('invalid and expired browser session tokens fail closed', async t => {
  const context = await fixture(t, { sessionTtlMs: 1000 });
  const invalid = await request(context.base, '/browser-runtime/session', {
    headers: { Origin: WEBSITE_ORIGIN, Authorization: 'Bearer invalid-token', 'X-ORIENT-API-Version': '1' }
  });
  assert.equal(invalid.status, 401);
  assert.equal(invalid.body.code, 'BROWSER_SESSION_INVALID');

  const token = await pairedSession(context);
  const valid = await request(context.base, '/browser-runtime/session', {
    headers: { Origin: WEBSITE_ORIGIN, Authorization: 'Bearer ' + token, 'X-ORIENT-API-Version': '1' }
  });
  assert.equal(valid.status, 200);
  context.advance(1001);
  const expired = await request(context.base, '/browser-runtime/session', {
    headers: { Origin: WEBSITE_ORIGIN, Authorization: 'Bearer ' + token, 'X-ORIENT-API-Version': '1' }
  });
  assert.equal(expired.status, 401);
  assert.equal(expired.body.code, 'BROWSER_SESSION_INVALID');
});

test('session revocation takes effect and credentials never enter access audit events', async t => {
  const context = await fixture(t);
  const token = await pairedSession(context);
  const active = await request(context.base, '/browser-runtime/session', {
    headers: { Origin: WEBSITE_ORIGIN, Authorization: 'Bearer ' + token, 'X-ORIENT-API-Version': '1' }
  });
  assert.equal(active.status, 200);
  const revoked = await request(context.base, '/browser-runtime/session', {
    method: 'DELETE',
    headers: { Origin: WEBSITE_ORIGIN, Authorization: 'Bearer ' + token, 'X-ORIENT-API-Version': '1' }
  });
  assert.equal(revoked.status, 200);
  const after = await request(context.base, '/browser-runtime/session', {
    headers: { Origin: WEBSITE_ORIGIN, Authorization: 'Bearer ' + token, 'X-ORIENT-API-Version': '1' }
  });
  assert.equal(after.status, 401);
  await new Promise(resolve => setImmediate(resolve));
  const logs = JSON.stringify(context.auditEvents);
  assert.equal(logs.includes(token), false);
  assert.doesNotMatch(logs, /prompt|memory|payload|authorization/i);
});

test('gateway preflight rejects unsupported methods and headers and advertises only the requested route method', async t => {
  const { base } = await fixture(t);
  const origin = { Origin: WEBSITE_ORIGIN };
  const preflight = headers => request(base, '/browser-runtime/pair/request', {
    method: 'OPTIONS', headers: { ...origin, ...headers }
  });

  const wrongMethod = await preflight({ 'Access-Control-Request-Method': 'DELETE' });
  assert.equal(wrongMethod.status, 403);
  assert.equal(wrongMethod.headers['access-control-allow-origin'], undefined);

  const wrongHeader = await preflight({
    'Access-Control-Request-Method': 'POST',
    'Access-Control-Request-Headers': 'Content-Type, X-Unlisted'
  });
  assert.equal(wrongHeader.status, 403);
  assert.equal(wrongHeader.headers['access-control-allow-origin'], undefined);

  const allowed = await preflight({
    'Access-Control-Request-Method': 'POST',
    'Access-Control-Request-Headers': 'content-type'
  });
  assert.equal(allowed.status, 204);
  assert.equal(allowed.headers['access-control-allow-methods'], 'POST');
  assert.equal(allowed.headers['access-control-allow-headers'], 'content-type');
});

test('gateway rejects noncanonical client version values', async t => {
  const context = await fixture(t);
  const token = await pairedSession(context);
  const response = await request(context.base, '/browser-runtime/session', {
    headers: { Origin: WEBSITE_ORIGIN, Authorization: 'Bearer ' + token, 'X-ORIENT-API-Version': '1.0' }
  });
  assert.equal(response.status, 426);
  assert.equal(response.body.code, 'BROWSER_VERSION_INCOMPATIBLE');
});

test('gateway access audit does not retain client-controlled user content', async t => {
  const { base, auditEvents } = await fixture(t);
  const sentinel = 'private-user-content-fixture';
  const response = await request(base, '/browser-runtime/version', {
    headers: { Origin: WEBSITE_ORIGIN, 'User-Agent': sentinel }
  });
  assert.equal(response.status, 200);
  assert.ok(auditEvents.length);
  assert.equal(JSON.stringify(auditEvents).includes(sentinel), false);
});


test('local Runtime can decline pairing without ever issuing a browser session', async t => {
  const { base, gateway, ownerHeaders } = await fixture(t);
  const { code } = gateway.createChallenge(principal);
  const pairing = await request(base, '/browser-runtime/pair/request', {
    method: 'POST', headers: browserHeaders(base), body: json({ code, apiVersion: 1 })
  });
  assert.equal(pairing.status, 202);
  const { requestId } = pairing.body;
  const declined = await request(base, '/browser-runtime/local/decline', {
    method: 'POST', headers: ownerHeaders, body: json({ requestId })
  });
  assert.equal(declined.status, 200);

  const result = await request(base, '/browser-runtime/pair/status', {
    method: 'POST', headers: browserHeaders(base), body: json({ requestId, apiVersion: 1 })
  });
  assert.equal(result.status, 403);
  assert.deepEqual(result.body, { ok: false, code: 'BROWSER_PAIRING_DECLINED' });
  const approval = await request(base, '/browser-runtime/local/approve', {
    method: 'POST', headers: ownerHeaders, body: json({ requestId })
  });
  assert.equal(approval.status, 400);
  assert.deepEqual(gateway.listPendingPairings(principal), []);
  assert.deepEqual(gateway.listSessions(principal), []);
});


test('local pairing routes require a local authenticated account even with a valid loopback Host and Origin', async t => {
  const { base } = await fixture(t);
  for (const operation of ['challenge', 'pending', 'sessions', 'approve', 'decline', 'revoke']) {
    const response = await request(base, '/browser-runtime/local/' + operation, {
      method: 'POST', headers: localHeaders(base), body: '{}'
    });
    assert.equal(response.status, 401, operation);
    assert.deepEqual(response.body, { ok: false, code: 'BROWSER_LOCAL_AUTH_REQUIRED' });
  }
});

test('local pairing rejects public sessions, invalid owner sessions, and missing owner CSRF', async t => {
  const { base, ownerHeaders } = await fixture(t);
  for (const cookie of ['orient_user_session=public-fixture', 'orient_owner_session=invalid-fixture']) {
    const response = await request(base, '/browser-runtime/local/challenge', {
      method: 'POST', headers: { ...localHeaders(base), Cookie: cookie }, body: '{}'
    });
    assert.equal(response.status, 401);
    assert.deepEqual(response.body, { ok: false, code: 'BROWSER_LOCAL_AUTH_REQUIRED' });
  }
  const response = await request(base, '/browser-runtime/local/challenge', {
    method: 'POST', headers: { ...localHeaders(base), Cookie: ownerHeaders.Cookie }, body: '{}'
  });
  assert.equal(response.status, 403);
  assert.deepEqual(response.body, { ok: false, code: 'BROWSER_LOCAL_CSRF_REJECTED' });
});

test('the HTTP server rejects an unrelated website and records sanitized action denials', async t => {
  const { base, actionEvents, auditEvents } = await fixture(t);
  const sentinel = 'private-origin-sentinel';
  const foreign = await request(base, '/browser-runtime/pair/request', {
    method: 'OPTIONS',
    headers: {
      Origin: 'https://' + sentinel + '.example',
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Private-Network': 'true'
    }
  });
  assert.equal(foreign.status, 403);
  assert.equal(foreign.headers['access-control-allow-private-network'], undefined);
  assert.equal(foreign.headers['access-control-allow-origin'], undefined);
  const wrongHost = await request(base, '/browser-runtime/' + sentinel, {
    headers: { Origin: WEBSITE_ORIGIN, Host: sentinel + '.example' }
  });
  assert.equal(wrongHost.status, 403);
  assert.equal(wrongHost.body.code, 'BROWSER_HOST_REJECTED');
  assert.deepEqual(actionEvents.map(({ type, tool }) => ({ type, tool })), [
    { type: 'action.denied', tool: 'browser-runtime.connection' },
    { type: 'action.denied', tool: 'browser-runtime.connection' }
  ]);
  assert.equal(JSON.stringify([actionEvents, auditEvents]).includes(sentinel), false);
});

test('preflight is inert and concurrent HTTP submissions consume the code only once', async t => {
  const { base, gateway, ownerHeaders } = await fixture(t);
  const challenge = await request(base, '/browser-runtime/local/challenge', {
    method: 'POST', headers: ownerHeaders, body: '{}'
  });
  assert.equal(challenge.status, 200);
  const preflight = await request(base, '/browser-runtime/pair/request', {
    method: 'OPTIONS',
    headers: {
      Origin: WEBSITE_ORIGIN,
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'content-type'
    }
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers['access-control-allow-credentials'], undefined);
  assert.equal(gateway.listPendingPairings(principal).length, 0);
  assert.equal(gateway.listSessions(principal).length, 0);
  const submit = () => request(base, '/browser-runtime/pair/request', {
    method: 'POST', headers: browserHeaders(base),
    body: json({ code: challenge.body.code, apiVersion: 1 })
  });
  const results = await Promise.all([submit(), submit()]);
  assert.deepEqual(results.map(result => result.status).sort(), [202, 401]);
  const [{ body: { requestId } }] = results.filter(result => result.status === 202);
  assert.equal(gateway.listPendingPairings(principal).length, 1);
  assert.equal(gateway.listSessions(principal).length, 0);
  const approved = await request(base, '/browser-runtime/local/approve', {
    method: 'POST', headers: ownerHeaders, body: json({ requestId })
  });
  assert.equal(approved.status, 200);
  assert.equal(gateway.listSessions(principal).length, 1);
});

test('an expired code is rejected over HTTP without creating a pairing', async t => {
  const { base, gateway, ownerHeaders, advance } = await fixture(t);
  const challenge = await request(base, '/browser-runtime/local/challenge', {
    method: 'POST', headers: ownerHeaders, body: '{}'
  });
  assert.equal(challenge.status, 200);
  advance(60_000);
  const pairing = await request(base, '/browser-runtime/pair/request', {
    method: 'POST', headers: browserHeaders(base), body: json({ code: challenge.body.code, apiVersion: 1 })
  });
  assert.equal(pairing.status, 401);
  assert.equal(pairing.body.code, 'BROWSER_PAIRING_CODE_INVALID');
  assert.deepEqual(gateway.listPendingPairings(principal), []);
});

test('session preflight allows authorization for the fixed session route only', async t => {
  const { base } = await fixture(t);
  const headers = {
    Origin: WEBSITE_ORIGIN,
    'Access-Control-Request-Method': 'DELETE',
    'Access-Control-Request-Headers': 'Authorization, X-Orient-API-Version',
    'Access-Control-Request-Private-Network': 'true'
  };
  const allowed = await request(base, '/browser-runtime/session', { method: 'OPTIONS', headers });
  assert.equal(allowed.status, 204);
  assert.equal(allowed.headers['access-control-allow-methods'], 'DELETE');
  assert.equal(allowed.headers['access-control-allow-headers'], 'authorization, x-orient-api-version');
  assert.equal(allowed.headers['access-control-allow-credentials'], undefined);
  const denied = await request(base, '/browser-runtime/local/revoke', { method: 'OPTIONS', headers });
  assert.equal(denied.status, 403);
  assert.equal(denied.headers['access-control-allow-private-network'], undefined);
});

test('a signed-in user pairs only their own account and the local owner can revoke without receiving credentials', async t => {
  const { base, ownerHeaders, gateway, actionEvents } = await fixture(t);
  const local = (operation, headers, payload = {}) => request(base, '/browser-runtime/local/' + operation, {
    method: 'POST', headers, body: json(payload)
  });
  const userA = { ...localHeaders(base), Cookie: 'orient_user_session=user-a', 'X-ORIENT-CSRF': USER_A_CSRF };
  const userB = { ...localHeaders(base), Cookie: 'orient_user_session=user-b', 'X-ORIENT-CSRF': USER_B_CSRF };
  const context = await request(base, '/browser-runtime/local/context', { headers: { Cookie: userA.Cookie } });
  assert.equal(context.status, 200);
  assert.deepEqual(context.body, { ok: true, role: 'user', csrfToken: USER_A_CSRF });
  const badCsrf = await local('challenge', { ...userA, 'X-ORIENT-CSRF': USER_B_CSRF });
  assert.equal(badCsrf.status, 403);
  const challenge = await local('challenge', userA, { role: 'owner', userId: 'user-b' });
  assert.equal(challenge.status, 200);
  const requestOptions = { method: 'POST', headers: browserHeaders(base) };
  const pairing = await request(base, '/browser-runtime/pair/request', {
    ...requestOptions, body: json({ apiVersion: 1, code: challenge.body.code })
  });
  assert.equal(pairing.status, 202);
  const { requestId } = pairing.body;
  assert.equal((await local('pending', userA)).body.pairings.length, 1);
  assert.deepEqual((await local('pending', userB)).body.pairings, []);
  assert.deepEqual((await local('pending', ownerHeaders)).body.pairings, []);
  assert.equal((await local('approve', userB, { requestId })).status, 400);
  assert.equal((await local('approve', ownerHeaders, { requestId })).status, 400);

  assert.equal((await local('approve', userA, { requestId })).status, 200);
  const paired = await request(base, '/browser-runtime/pair/status', {
    ...requestOptions, body: json({ apiVersion: 1, requestId })
  });
  assert.equal(paired.status, 200);
  const { token } = paired.body;
  assert.equal(gateway.authenticate(token).principal.userId, 'user-a');
  assert.equal(gateway.authenticate(token).principal.role, 'user');
  const browser = { Origin: WEBSITE_ORIGIN, Authorization: 'Bearer ' + token, 'X-ORIENT-API-Version': '1' };
  const status = await request(base, '/browser-runtime/session', { headers: browser });
  assert.equal(status.body.session.role, 'user');
  assert.equal((await request(base, '/owner/session', { headers: browser })).status, 401);
  assert.deepEqual((await local('sessions', userB)).body.sessions, []);
  const ownerSessions = await local('sessions', ownerHeaders);
  const [entry] = ownerSessions.body.sessions;
  assert.equal(entry.role, 'user');
  assert.deepEqual(Object.keys(entry).sort(), ['createdAt', 'expiresAt', 'origin', 'role', 'sessionId']);
  assert.ok(!ownerSessions.text.includes(token));
  assert.equal((await local('revoke', userB, { sessionId: entry.sessionId })).body.revoked, false);
  assert.equal((await local('revoke', ownerHeaders, { sessionId: entry.sessionId })).body.revoked, true);
  assert.equal((await request(base, '/browser-runtime/session', { headers: browser })).status, 401);
  assert.ok(actionEvents.some(event => event.type === 'action.succeeded' && event.tool === 'browser-runtime.pairing'));
});

test('account revocation invalidates user codes, pending pairings and active sessions', () => {
  const gateway = new BrowserRuntimeGateway({ allowedOrigin: WEBSITE_ORIGIN });
  const user = createPersistencePrincipal({ tenantId: 'local', userId: 'paired-user', role: 'user', sessionId: 'user-login' });
  const pairingRequest = () => {
    const { code } = gateway.createChallenge(user);
    return gateway.requestPairing({ code, origin: WEBSITE_ORIGIN, apiVersion: 1 });
  };
  const { requestId } = pairingRequest();
  gateway.approvePairing(requestId, user);
  const { token } = gateway.pollPairing({ requestId, origin: WEBSITE_ORIGIN, apiVersion: 1 });
  const pending = pairingRequest();
  const { code } = gateway.createChallenge(user);
  gateway.revokeAccount('local', 'user', user.userId);
  assert.equal(gateway.authenticate(token), null);
  assert.throws(() => gateway.approvePairing(pending.requestId, user), { code: 'BROWSER_PAIRING_EXPIRED' });
  assert.throws(() => gateway.requestPairing({ code, origin: WEBSITE_ORIGIN, apiVersion: 1 }), {
    code: 'BROWSER_PAIRING_CODE_INVALID'
  });
});

for (const route of ['/owner/password', '/api/owner/password']) {
  test(`successful password change through ${route} revokes paired owner sessions only`, async t => {
    const context = await fixture(t, { persistedOwner: true });
    const { base, gateway, ownerHeaders } = context;
    const token = await pairedSession(context);
    const user = createPersistencePrincipal({ tenantId: 'local', userId: 'other-user', role: 'user', sessionId: 'user-login' });
    const { code } = gateway.createChallenge(user);
    const { requestId } = gateway.requestPairing({ code, origin: WEBSITE_ORIGIN, apiVersion: 1 });
    gateway.approvePairing(requestId, user);
    const userSession = gateway.pollPairing({ requestId, origin: WEBSITE_ORIGIN, apiVersion: 1 });
    const status = token => request(base, '/browser-runtime/session', {
      headers: { Origin: WEBSITE_ORIGIN, Authorization: 'Bearer ' + token, 'X-ORIENT-API-Version': '1' }
    });
    assert.equal((await status(token)).status, 200);
    const newPassword = 'phase-a-rotated-owner-fixture';
    const invalid = await request(base, route, {
      method: 'POST', headers: ownerHeaders, body: json({ password: newPassword, confirmPassword: 'different' })
    });
    assert.equal(invalid.status, 400);
    assert.equal((await status(token)).status, 200);
    const changed = await request(base, route, {
      method: 'POST', headers: ownerHeaders, body: json({ password: newPassword, confirmPassword: newPassword })
    });
    assert.equal(changed.status, 200);
    assert.equal((await status(token)).status, 401);
    assert.equal((await status(userSession.token)).body.session.role, 'user');
  });
}

test('successful browser and local revocations enter the action ledger without session credentials', async t => {
  const context = await fixture(t);
  const { base, gateway, ownerHeaders, actionEvents } = context;
  const localToken = await pairedSession(context);
  const { sessionId } = gateway.authenticate(localToken);
  const local = await request(base, '/browser-runtime/local/revoke', {
    method: 'POST', headers: ownerHeaders, body: json({ sessionId })
  });
  assert.equal(local.body.revoked, true);
  const browserToken = await pairedSession(context);
  const browser = await request(base, '/browser-runtime/session', {
    method: 'DELETE',
    headers: { Origin: WEBSITE_ORIGIN, Authorization: 'Bearer ' + browserToken, 'X-ORIENT-API-Version': '1' }
  });
  assert.equal(browser.body.revoked, true);
  const revocations = actionEvents.filter(event => event.tool === 'browser-runtime.session-revoked');
  assert.equal(revocations.length, 2);
  assert.ok(revocations.every(event => event.type === 'action.succeeded'));
  for (const secret of [localToken, browserToken, sessionId]) {
    assert.equal(JSON.stringify(revocations).includes(secret), false);
  }
});


test('a missing gateway API version returns 503 only to the configured origin', async t => {
  const { base } = await fixture(t, { missingApiVersion: true });
  const url = '/browser-runtime/version';
  const allowed = await request(base, url, { headers: { Origin: WEBSITE_ORIGIN } });
  assert.equal(allowed.status, 503);
  assert.deepEqual(allowed.body, { ok: false, code: 'BROWSER_GATEWAY_UNAVAILABLE' });
  assert.equal(allowed.headers['access-control-allow-origin'], WEBSITE_ORIGIN);

  const foreign = await request(base, url, { headers: { Origin: 'https://other.example' } });
  assert.equal(foreign.status, 403);
  assert.equal(foreign.headers['access-control-allow-origin'], undefined);
});


test('a missing API version preserves valid preflight without permitting foreign or invalid preflight', async t => {
  const { base } = await fixture(t, { missingApiVersion: true });
  const headers = {
    Origin: WEBSITE_ORIGIN,
    'Access-Control-Request-Method': 'GET',
    'Access-Control-Request-Private-Network': 'true'
  };
  const options = extra => request(base, '/browser-runtime/version', {
    method: 'OPTIONS', headers: { ...headers, ...extra }
  });
  const allowed = await options();
  assert.equal(allowed.status, 204);
  assert.equal(allowed.headers['access-control-allow-origin'], WEBSITE_ORIGIN);
  assert.equal(allowed.headers['access-control-allow-private-network'], 'true');
  for (const invalid of [{ Origin: 'https://other.example' }, { 'Access-Control-Request-Method': 'POST' }]) {
    const response = await options(invalid);
    assert.equal(response.status, 403);
    assert.equal(response.headers['access-control-allow-origin'], undefined);
    assert.equal(response.headers['access-control-allow-private-network'], undefined);
  }
});
