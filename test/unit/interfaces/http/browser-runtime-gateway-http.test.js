'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const createServer = require('../../../../src/interfaces/http/server');
const BrowserRuntimeGateway = require('../../../../src/interfaces/http/browser-runtime-gateway');
const OwnerAuthService = require('../../../../src/core/security/owner-auth-service');
const { assertLocalHttpHost } = require('../../../../src/core/config/local-bind-policy');

const WEBSITE_ORIGIN = 'https://orient.example';
const OWNER_PASSWORD = ['browser-runtime', 'owner', 'fixture'].join('-');

async function fixture(t, options = {}) {
  let now = Date.parse('2026-12-18T12:00:00.000Z');
  const auditEvents = [];
  const gateway = new BrowserRuntimeGateway({
    allowedOrigins: [WEBSITE_ORIGIN],
    apiVersion: 1,
    challengeTtlMs: 60_000,
    pairingTtlMs: 60_000,
    sessionTtlMs: options.sessionTtlMs || 60_000,
    now: () => now
  });
  const server = createServer({
    memoryRoutes: {},
    agentRoutes: {},
    ownerAuth: new OwnerAuthService({ password: OWNER_PASSWORD }),
    userSessionResolver(req) {
      if (req.headers.cookie !== 'orient_user_session=public-fixture') return null;
      return { userId: 'public-user', sessionId: 'public-session' };
    },
    browserRuntimeGateway: gateway,
    browserRuntimeAllowedOrigins: [WEBSITE_ORIGIN],
    browserRuntimeVersion: '1.2.3',
    accessAudit: { async record(event) { auditEvents.push(event); } }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const base = 'http://127.0.0.1:' + server.address().port;
  t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const login = await request(base, '/owner/login', {
    method: 'POST', headers: localHeaders(base), body: json({ password: OWNER_PASSWORD })
  });
  assert.equal(login.status, 200);
  const ownerHeaders = {
    ...localHeaders(base),
    Cookie: login.headers['set-cookie'][0].split(';', 1)[0],
    'X-ORIENT-CSRF': login.body.csrfToken
  };
  return { gateway, base, ownerHeaders, auditEvents, advance(ms) { now += ms; } };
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

test('gateway uses exact-origin CORS and rejects incompatible client versions', async t => {
  const context = await fixture(t);
  const version = await request(context.base, '/browser-runtime/version', {
    headers: { Origin: WEBSITE_ORIGIN }
  });
  assert.equal(version.status, 200);
  assert.equal(version.headers['access-control-allow-origin'], WEBSITE_ORIGIN);
  assert.equal(version.body.apiVersion, 1);
  assert.equal(version.body.runtimeVersion, '1.2.3');

  const challenge = context.gateway.createChallenge();
  const incompatible = await request(context.base, '/browser-runtime/pair/request', {
    method: 'POST', headers: browserHeaders(context.base),
    body: json({ code: challenge.code, apiVersion: 999 })
  });
  assert.equal(incompatible.status, 426);
  assert.equal(incompatible.body.code, 'BROWSER_VERSION_INCOMPATIBLE');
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
  const { code } = gateway.createChallenge();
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
  assert.deepEqual(gateway.listPendingPairings(), []);
  assert.deepEqual(gateway.listSessions(), []);
});


test('local pairing routes require an authenticated owner even with a valid loopback Host and Origin', async t => {
  const { base } = await fixture(t);
  for (const operation of ['challenge', 'pending', 'sessions', 'approve', 'decline', 'revoke']) {
    const response = await request(base, '/browser-runtime/local/' + operation, {
      method: 'POST', headers: localHeaders(base), body: '{}'
    });
    assert.equal(response.status, 401, operation);
    assert.deepEqual(response.body, { ok: false, code: 'OWNER_AUTH_REQUIRED' });
  }
});

test('local pairing rejects public sessions, invalid owner sessions, and missing owner CSRF', async t => {
  const { base, ownerHeaders } = await fixture(t);
  for (const cookie of ['orient_user_session=public-fixture', 'orient_owner_session=invalid-fixture']) {
    const response = await request(base, '/browser-runtime/local/challenge', {
      method: 'POST', headers: { ...localHeaders(base), Cookie: cookie }, body: '{}'
    });
    assert.equal(response.status, 401);
    assert.deepEqual(response.body, { ok: false, code: 'OWNER_AUTH_REQUIRED' });
  }
  const response = await request(base, '/browser-runtime/local/challenge', {
    method: 'POST', headers: { ...localHeaders(base), Cookie: ownerHeaders.Cookie }, body: '{}'
  });
  assert.equal(response.status, 403);
  assert.deepEqual(response.body, { ok: false, code: 'OWNER_CSRF_REJECTED' });
});
