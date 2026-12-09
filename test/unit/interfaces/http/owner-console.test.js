'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const createServer = require('../../../../src/interfaces/http/server');
const OwnerAuthService = require('../../../../src/core/security/owner-auth-service');
const OwnerIdentityService = require('../../../../src/core/security/owner-identity-service');
const OwnerIdentityRuntimeAdapter = require('../../../../src/core/security/owner-identity-runtime-adapter');

const PASSWORD = 'correct-horse-battery-staple-2026';

async function withServer(ownerAuth, run, agentRoutes = {}, memoryRoutes = {}) {
  const auditEvents = [];
  const server = createServer({
    memoryRoutes,
    agentRoutes,
    ownerAuth,
    accessAudit: {
      async record(event) { auditEvents.push(event); },
      async listRecent(limit) { return auditEvents.slice(-limit).reverse(); }
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const origin = 'http://127.0.0.1:' + address.port;
  try {
    await run({ origin, auditEvents });
  } finally {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}

async function request(origin, pathname, { method = 'GET', headers = {}, body, redirect } = {}) {
  return fetch(origin + pathname, {
    method,
    headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
    body,
    ...(redirect ? { redirect } : {})
  });
}

test('owner console requires an owner session and is served with restrictive security headers', async () => {
  await withServer(new OwnerAuthService({ password: PASSWORD }), async ({ origin }) => {
    const denied = await request(origin, '/owner', { redirect: 'manual' });
    assert.equal(denied.status, 302);
    assert.equal(denied.headers.get('location'), '/auth?mode=owner');

    const login = await request(origin, '/owner/login', {
      method: 'POST',
      headers: { Origin: origin },
      body: JSON.stringify({ password: PASSWORD })
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const response = await request(origin, '/owner', { headers: { Cookie: cookie } });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('cache-control'), /no-store/);
    assert.match(response.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    assert.match(await response.text(), /لوحة تحكم المالك/);
  });
});

test('legacy /memory page remains Runtime-owned and available to authenticated owners only', async () => {
  let memoryPageCalls = 0;
  await withServer(new OwnerAuthService({ password: PASSWORD }), async ({ origin }) => {
    const anonymous = await request(origin, '/memory');
    assert.equal(anonymous.status, 401);

    const login = await request(origin, '/owner/login', {
      method: 'POST',
      headers: { Origin: origin },
      body: JSON.stringify({ password: PASSWORD })
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie').split(';')[0];

    const page = await request(origin, '/memory', { headers: { Cookie: cookie } });
    assert.equal(page.status, 200);
    assert.equal(await page.text(), 'owner memory page');
  }, {}, {
    home(_req, res) {
      memoryPageCalls += 1;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('owner memory page');
    },
    add() {},
    delete() {}
  });
  assert.equal(memoryPageCalls, 1);
});

test('owner audit endpoint refuses unauthenticated access', async () => {
  await withServer(new OwnerAuthService({ password: PASSWORD }), async ({ origin }) => {
    const response = await request(origin, '/owner/audit');
    assert.equal(response.status, 401);
    assert.equal((await response.json()).code, 'OWNER_AUTH_REQUIRED');
  });
});

test('owner login requires same origin and issues an HttpOnly SameSite cookie', async () => {
  await withServer(new OwnerAuthService({ password: PASSWORD }), async ({ origin }) => {
    const rejected = await request(origin, '/owner/login', {
      method: 'POST',
      body: JSON.stringify({ password: PASSWORD })
    });
    assert.equal(rejected.status, 403);

    const response = await request(origin, '/owner/login', {
      method: 'POST',
      headers: { Origin: origin },
      body: JSON.stringify({ password: PASSWORD })
    });
    assert.equal(response.status, 200);
    const cookie = response.headers.get('set-cookie');
    assert.match(cookie, /orient_owner_session=/);
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=Strict/);
    assert.match(cookie, /Path=\//);
    assert.doesNotMatch(cookie, /Secure/); // Local HTTP; production HTTPS sets Secure.
    const payload = await response.json();
    assert.equal(typeof payload.csrfToken, 'string');
    assert.equal(payload.csrfToken.length, 43);
    assert.equal(cookie.includes(payload.csrfToken), false);
  });
});

test('authenticated owner can view audit events; logout enforces CSRF and revokes session', async () => {
  await withServer(new OwnerAuthService({ password: PASSWORD }), async ({ origin, auditEvents }) => {
    const login = await request(origin, '/owner/login', {
      method: 'POST',
      headers: { Origin: origin },
      body: JSON.stringify({ password: PASSWORD })
    });
    assert.equal(login.status, 200);
    const sessionCookie = login.headers.get('set-cookie').split(';')[0];
    const { csrfToken } = await login.json();

    const session = await request(origin, '/owner/session', { headers: { Cookie: sessionCookie } });
    assert.equal(session.status, 200);
    assert.equal((await session.json()).csrfToken, csrfToken);

    const audit = await request(origin, '/owner/audit', { headers: { Cookie: sessionCookie } });
    assert.equal(audit.status, 200);
    assert.equal((await audit.json()).ok, true);

    const rejectedLogout = await request(origin, '/owner/logout', {
      method: 'POST',
      headers: { Origin: origin, Cookie: sessionCookie },
      body: '{}'
    });
    assert.equal(rejectedLogout.status, 403);

    const logout = await request(origin, '/owner/logout', {
      method: 'POST',
      headers: { Origin: origin, Cookie: sessionCookie, 'X-ORIENT-CSRF': csrfToken },
      body: '{}'
    });
    assert.equal(logout.status, 200);
    assert.match(logout.headers.get('set-cookie'), /Max-Age=0/);

    const afterLogout = await request(origin, '/owner/audit', { headers: { Cookie: sessionCookie } });
    assert.equal(afterLogout.status, 401);
    assert.ok(auditEvents.some(event => event.authenticationOutcome === 'authenticated'));
  });
});

test('owner endpoints fail closed until a password is configured', async () => {
  await withServer(new OwnerAuthService({ password: '' }), async ({ origin }) => {
    const response = await request(origin, '/owner/audit');
    assert.equal(response.status, 503);
    assert.equal((await response.json()).code, 'OWNER_AUTH_NOT_CONFIGURED');
  });
});

test('operational dashboard and APIs require the owner session in production composition', async () => {
  await withServer(new OwnerAuthService({ password: PASSWORD }), async ({ origin }) => {
    const deniedDashboard = await request(origin, '/dashboard');
    assert.equal(deniedDashboard.status, 401);
    const deniedAgent = await request(origin, '/agent', {
      method: 'POST',
      body: JSON.stringify({ input: 'must not execute' })
    });
    assert.equal(deniedAgent.status, 401);

    const login = await request(origin, '/owner/login', {
      method: 'POST',
      headers: { Origin: origin },
      body: JSON.stringify({ password: PASSWORD })
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie').split(';')[0];

    const dashboard = await request(origin, '/dashboard', { headers: { Cookie: cookie } });
    assert.equal(dashboard.status, 200);

    const crossOriginMutation = await request(origin, '/agent', {
      method: 'POST',
      headers: { Cookie: cookie, Origin: 'https://attacker.example' },
      body: JSON.stringify({ input: 'must not execute' })
    });
    assert.equal(crossOriginMutation.status, 403);
  });
});

test('owner approval inbox is private and approve/cancel actions require CSRF', async () => {
  const approval = {
    approvalId: 'approval-123',
    executionId: 'exec-123',
    step: 1,
    tool: 'project.execute_change',
    capability: 'workspace.write',
    expiresAt: new Date(Date.now() + 60000).toISOString()
  };
  const calls = [];
  const agentRoutes = {
    async pendingApprovals(_req, res) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify([approval]));
    },
    async resume(_req, res, executionId, body) {
      calls.push({ action: 'resume', executionId, body });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ status: 'resumed', executionId, approval: body.approval }));
    },
    async cancel(_req, res, executionId, body) {
      calls.push({ action: 'cancel', executionId, body });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ status: 'cancelled', executionId }));
    }
  };

  await withServer(new OwnerAuthService({ password: PASSWORD }), async ({ origin }) => {
    const denied = await request(origin, '/owner/approvals');
    assert.equal(denied.status, 401);

    const login = await request(origin, '/owner/login', {
      method: 'POST',
      headers: { Origin: origin },
      body: JSON.stringify({ password: PASSWORD })
    });
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const { csrfToken } = await login.json();

    const inbox = await request(origin, '/owner/approvals?limit=50', {
      headers: { Cookie: cookie }
    });
    assert.equal(inbox.status, 200);
    assert.equal((await inbox.json())[0].approvalId, 'approval-123');

    const csrfDenied = await request(origin, '/owner/executions/exec-123/resume', {
      method: 'POST',
      headers: { Origin: origin, Cookie: cookie },
      body: JSON.stringify({ approval: { approvalId: 'approval-123' } })
    });
    assert.equal(csrfDenied.status, 403);

    const resumed = await request(origin, '/owner/executions/exec-123/resume', {
      method: 'POST',
      headers: { Origin: origin, Cookie: cookie, 'X-ORIENT-CSRF': csrfToken },
      body: JSON.stringify({ approval: { approvalId: 'approval-123' }, ignored: 'must not pass through' })
    });
    assert.equal(resumed.status, 200);
    assert.deepEqual((await resumed.json()).approval, { approvalId: 'approval-123' });
    assert.equal(calls[0].action, 'resume');
    assert.deepEqual(calls[0].body, { approval: { approvalId: 'approval-123' } });

    const cancelled = await request(origin, '/owner/executions/exec-123/cancel', {
      method: 'POST',
      headers: { Origin: origin, Cookie: cookie, 'X-ORIENT-CSRF': csrfToken },
      body: JSON.stringify({ reason: 'owner_rejected' })
    });
    assert.equal(cancelled.status, 200);
    assert.equal(calls[1].action, 'cancel');
    assert.equal(calls[1].body.reason, 'owner_rejected');
  }, agentRoutes);
});

test('runtime owner login validates the canonical email against the shared owner identity', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-runtime-owner-email-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const bootstrapPassword = String(crypto.randomInt(1000000000, 9999999999));
  const identity = new OwnerIdentityService({
    stateFile: path.join(dataDir, 'owner.json'),
    ownerEmail: 'owner@example.com',
    bootstrapPassword
  });
  const ownerAuth = new OwnerIdentityRuntimeAdapter({ identity });

  await withServer(ownerAuth, async ({ origin }) => {
    const wrongEmail = await request(origin, '/owner/login', {
      method: 'POST',
      headers: { Origin: origin },
      body: JSON.stringify({ email: 'attacker@example.com', password: bootstrapPassword })
    });
    assert.equal(wrongEmail.status, 401);

    const login = await request(origin, '/owner/login', {
      method: 'POST',
      headers: { Origin: origin },
      body: JSON.stringify({ email: ' OWNER@EXAMPLE.COM ', password: bootstrapPassword })
    });
    assert.equal(login.status, 200);
    const payload = await login.json();
    assert.equal(payload.passwordChangeRequired, true);
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const session = await request(origin, '/owner/session', { headers: { Cookie: cookie } });
    assert.equal(session.status, 200);
    assert.equal((await session.json()).passwordChangeRequired, true);
  });
});


test('canonical owner login lockout survives restart and persists only a keyed source digest', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-owner-lockout-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const stateFile = path.join(dataDir, 'owner.json');
  const sourceIp = '203.0.113.77';
  const bootstrapPassword = String(crypto.randomInt(1000000000, 9999999999));
  let now = 1_800_000_000_000;
  const options = {
    stateFile,
    ownerEmail: 'owner@example.com',
    bootstrapPassword,
    maxLoginFailures: 3,
    loginLockoutMs: 60_000,
    now: () => now
  };
  const identity = new OwnerIdentityService(options);

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const result = await identity.login({
      email: 'attacker@example.com',
      password: 'incorrect',
      sourceIp
    });
    assert.equal(result.code, 'OWNER_LOGIN_FAILED');
  }

  const persisted = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(persisted.loginFailures.length, 1);
  assert.equal(JSON.stringify(persisted).includes(sourceIp), false);

  const restartedIdentity = new OwnerIdentityService({ ...options, bootstrapPassword: undefined });
  const restartedAdapter = new OwnerIdentityRuntimeAdapter({
    identity: restartedIdentity,
    maxFailures: 3,
    lockoutMs: 60_000,
    now: () => now
  });
  const blocked = await restartedAdapter.login({
    email: 'owner@example.com',
    password: bootstrapPassword,
    sourceIp
  });
  assert.equal(blocked.code, 'OWNER_LOGIN_RATE_LIMITED');

  const otherSource = await restartedAdapter.login({
    email: 'owner@example.com',
    password: bootstrapPassword,
    sourceIp: '203.0.113.78'
  });
  assert.equal(otherSource.ok, true);

  now += 60_001;
  const afterExpiry = await restartedAdapter.login({
    email: 'owner@example.com',
    password: bootstrapPassword,
    sourceIp
  });
  assert.equal(afterExpiry.ok, true);
});

test('concurrent owner failures cannot bypass the persisted per-source threshold', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-owner-lockout-race-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const identity = new OwnerIdentityService({
    stateFile: path.join(dataDir, 'owner.json'),
    ownerEmail: 'owner@example.com',
    bootstrapPassword: String(crypto.randomInt(1000000000, 9999999999)),
    maxLoginFailures: 3,
    loginLockoutMs: 60_000
  });
  const attempts = await Promise.all(Array.from({ length: 8 }, () => identity.login({
    email: 'wrong@example.com',
    password: 'incorrect',
    sourceIp: '198.51.100.19'
  })));
  assert.equal(attempts.filter(result => result.code === 'OWNER_LOGIN_FAILED').length, 3);
  assert.equal(attempts.filter(result => result.code === 'OWNER_LOGIN_RATE_LIMITED').length, 5);
});
