'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createOwnerServer } = require('../../server');
const createRuntimeServer = require('../../src/interfaces/http/server');

const BOOTSTRAP_CREDENTIAL = ['temporary', 'owner', 'test', 'password'].join('-');
const ROTATED_CREDENTIAL = ['permanent', 'owner', 'test', 'password'].join('-');
const PUBLIC_CREDENTIAL = ['public', 'user', 'test', 'password'].join('-');

async function startServer(t, activityAudit = null) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-owner-users-'));
  const instance = createOwnerServer({
    dataDir,
    bootstrapPassword: BOOTSTRAP_CREDENTIAL,
    activityAudit,
    log: () => {}
  });
  await new Promise((resolve, reject) => {
    instance.server.once('error', reject);
    instance.server.listen(0, '127.0.0.1', resolve);
  });
  const baseUrl = 'http://127.0.0.1:' + instance.server.address().port;
  t.after(async () => {
    await new Promise(resolve => instance.server.close(resolve));
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  return { baseUrl, instance };
}

async function startRuntimeServer(t, userSessionResolver, onCreateTask) {
  const server = createRuntimeServer({
    memoryRoutes: {},
    agentRoutes: {
      async createTask() { onCreateTask(); }
    },
    ownerAuth: {
      enabled: true,
      authenticate() { return null; },
      status() { return { passwordChangeRequired: false }; }
    },
    userSessionResolver
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
  });
  return baseUrl;
}

async function postRuntimeTask(baseUrl, cookie) {
  return fetch(baseUrl + '/api/v1/tasks', {
    method: 'POST',
    headers: { Cookie: cookie, 'Content-Type': 'application/json', Origin: baseUrl },
    body: JSON.stringify({ goal: 'must not execute' })
  });
}

function cookieFrom(response) {
  const header = response.headers.get('set-cookie');
  assert.ok(header, 'successful authentication should set a session cookie');
  return header.split(';', 1)[0];
}

async function postJson(url, body, cookie, origin, csrfToken) {
  const headers = { 'Content-Type': 'application/json' };
  if (cookie) headers.Cookie = cookie;
  if (origin) headers.Origin = origin;
  if (csrfToken) headers['x-orient-csrf'] = csrfToken;
  return fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
}

test('owner can suspend a user, revoke active sessions, and restore access', async t => {
  const { baseUrl, instance } = await startServer(t);

  const ownerLogin = await postJson(baseUrl + '/api/owner/login', {
    username: 'Admin',
    password: BOOTSTRAP_CREDENTIAL
  }, null, baseUrl);
  assert.equal(ownerLogin.status, 200);
  const ownerLoginData = await ownerLogin.json();
  let ownerCookie = cookieFrom(ownerLogin);
  let ownerCsrf = ownerLoginData.csrfToken;

  const passwordChange = await postJson(baseUrl + '/api/owner/password', {
    password: ROTATED_CREDENTIAL,
    confirmPassword: ROTATED_CREDENTIAL
  }, ownerCookie, baseUrl, ownerCsrf);
  assert.equal(passwordChange.status, 200);
  const passwordChangeData = await passwordChange.json();
  ownerCookie = cookieFrom(passwordChange);
  ownerCsrf = passwordChangeData.csrfToken;

  const registration = await postJson(baseUrl + '/api/auth/register', {
    username: 'test-user',
    password: PUBLIC_CREDENTIAL
  }, null, baseUrl);
  assert.equal(registration.status, 201);
  const userCookie = cookieFrom(registration);
  const accountResponse = await fetch(baseUrl + '/api/auth/me', { headers: { Cookie: userCookie } });
  assert.equal(accountResponse.status, 200);
  const resolvedUserSession = instance.resolveUserSession({ headers: { cookie: userCookie } });
  assert.equal(typeof resolvedUserSession.sessionId, 'string');
  assert.equal(instance.resolveUserSession({ headers: {} }), null);

  const usersResponse = await fetch(baseUrl + '/api/owner/users', { headers: { Cookie: ownerCookie } });
  assert.equal(usersResponse.status, 200);
  const usersData = await usersResponse.json();
  const user = usersData.users.find(item => item.username === 'test-user');
  assert.ok(user);
  assert.deepEqual(instance.getAccountMetrics(), { registeredAccounts: 1, newAccountsLast7Days: 1, disabledAccounts: 0 });
  assert.equal(resolvedUserSession.userId, user.id);

  const rejectedOrigin = await fetch(baseUrl + '/api/owner/users/' + user.id, {
    method: 'PATCH',
    headers: { Cookie: ownerCookie, Origin: 'https://attacker.example', 'Content-Type': 'application/json', 'x-orient-csrf': ownerCsrf },
    body: JSON.stringify({ disabled: true })
  });
  assert.equal(rejectedOrigin.status, 403);

  const suspend = await fetch(baseUrl + '/api/owner/users/' + user.id, {
    method: 'PATCH',
    headers: { Cookie: ownerCookie, Origin: baseUrl, 'Content-Type': 'application/json', 'x-orient-csrf': ownerCsrf },
    body: JSON.stringify({ disabled: true })
  });
  assert.equal(suspend.status, 200);
  assert.equal((await suspend.json()).user.disabled, true);

  const revokedSession = await fetch(baseUrl + '/api/auth/me', { headers: { Cookie: userCookie } });
  assert.equal(revokedSession.status, 401);
  assert.equal(instance.resolveUserSession({ headers: { cookie: userCookie } }), null);

  const disabledLogin = await postJson(baseUrl + '/api/auth/login', {
    username: 'test-user',
    password: PUBLIC_CREDENTIAL
  }, null, baseUrl);
  assert.equal(disabledLogin.status, 401);

  const restore = await fetch(baseUrl + '/api/owner/users/' + user.id, {
    method: 'PATCH',
    headers: { Cookie: ownerCookie, Origin: baseUrl, 'Content-Type': 'application/json', 'x-orient-csrf': ownerCsrf },
    body: JSON.stringify({ disabled: false })
  });
  assert.equal(restore.status, 200);
  assert.equal((await restore.json()).user.disabled, false);

  const enabledLogin = await postJson(baseUrl + '/api/auth/login', {
    username: 'test-user',
    password: PUBLIC_CREDENTIAL
  }, null, baseUrl);
  assert.equal(enabledLogin.status, 200);
  const freshUserCookie = cookieFrom(enabledLogin);
  assert.ok(instance.resolveUserSession({ headers: { cookie: freshUserCookie } }));
  const originalNow = Date.now;
  try {
    Date.now = () => originalNow() + 9 * 60 * 60 * 1000;
    assert.equal(instance.resolveUserSession({ headers: { cookie: freshUserCookie } }), null);
  } finally {
    Date.now = originalNow;
  }
});

test('disabled accounts and expired user sessions receive 401 from the real Runtime task endpoint', async t => {
  const { baseUrl, instance } = await startServer(t);
  const ownerLogin = await postJson(baseUrl + '/api/owner/login', {
    username: 'Admin',
    password: BOOTSTRAP_CREDENTIAL
  }, null, baseUrl);
  assert.equal(ownerLogin.status, 200);
  const ownerLoginData = await ownerLogin.json();
  let ownerCookie = cookieFrom(ownerLogin);
  let ownerCsrf = ownerLoginData.csrfToken;

  const passwordChange = await postJson(baseUrl + '/api/owner/password', {
    password: ROTATED_CREDENTIAL,
    confirmPassword: ROTATED_CREDENTIAL
  }, ownerCookie, baseUrl, ownerCsrf);
  assert.equal(passwordChange.status, 200);
  const passwordChangeData = await passwordChange.json();
  ownerCookie = cookieFrom(passwordChange);
  ownerCsrf = passwordChangeData.csrfToken;

  const registration = await postJson(baseUrl + '/api/auth/register', {
    username: 'runtime-user',
    password: PUBLIC_CREDENTIAL
  }, null, baseUrl);
  assert.equal(registration.status, 201);
  const originalUserCookie = cookieFrom(registration);
  const usersResponse = await fetch(baseUrl + '/api/owner/users', { headers: { Cookie: ownerCookie } });
  assert.equal(usersResponse.status, 200);
  const user = (await usersResponse.json()).users.find(item => item.username === 'runtime-user');
  assert.ok(user);

  let runtimeCalls = 0;
  const resolvedRuntimeSessions = [];
  const runtimeBaseUrl = await startRuntimeServer(
    t,
    req => {
      const session = instance.resolveUserSession(req);
      resolvedRuntimeSessions.push(session);
      return session;
    },
    () => { runtimeCalls += 1; }
  );

  const suspend = await fetch(baseUrl + '/api/owner/users/' + user.id, {
    method: 'PATCH',
    headers: {
      Cookie: ownerCookie, Origin: baseUrl, 'Content-Type': 'application/json',
      'x-orient-csrf': ownerCsrf
    },
    body: JSON.stringify({ disabled: true })
  });
  assert.equal(suspend.status, 200);
  assert.equal((await suspend.json()).user.disabled, true);

  const disabledAccountRequest = await postRuntimeTask(runtimeBaseUrl, originalUserCookie);
  assert.equal(disabledAccountRequest.status, 401);
  assert.equal(resolvedRuntimeSessions[0], null, 'the real session resolver must reject the disabled account');

  const restore = await fetch(baseUrl + '/api/owner/users/' + user.id, {
    method: 'PATCH',
    headers: {
      Cookie: ownerCookie, Origin: baseUrl, 'Content-Type': 'application/json',
      'x-orient-csrf': ownerCsrf
    },
    body: JSON.stringify({ disabled: false })
  });
  assert.equal(restore.status, 200);

  const login = await postJson(baseUrl + '/api/auth/login', {
    username: 'runtime-user',
    password: PUBLIC_CREDENTIAL
  }, null, baseUrl);
  assert.equal(login.status, 200);
  const activeUserCookie = cookieFrom(login);
  const originalNow = Date.now;
  try {
    Date.now = () => originalNow() + 9 * 60 * 60 * 1000;
    const expiredSessionRequest = await postRuntimeTask(runtimeBaseUrl, activeUserCookie);
    assert.equal(expiredSessionRequest.status, 401);
    assert.equal(resolvedRuntimeSessions[1], null, 'the real session resolver must reject the expired session');
  } finally {
    Date.now = originalNow;
  }

  assert.equal(runtimeCalls, 0, 'neither rejected request may reach Runtime task creation');
});


test('website records authentication outcomes without account or credential data', async t => {
  const outcomes = [];
  const activityAudit = {
    recordAuthenticationOutcome(outcome) {
      outcomes.push(outcome);
      return Promise.resolve();
    }
  };
  const { baseUrl } = await startServer(t, activityAudit);
  const registration = await postJson(baseUrl + '/api/auth/register', {
    username: 'audit-user',
    password: PUBLIC_CREDENTIAL
  }, null, baseUrl);
  assert.equal(registration.status, 201);

  const failed = await postJson(baseUrl + '/api/auth/login', {
    username: 'audit-user',
    password: 'incorrect-audit-password'
  }, null, baseUrl);
  assert.equal(failed.status, 401);

  const succeeded = await postJson(baseUrl + '/api/auth/login', {
    username: 'audit-user',
    password: PUBLIC_CREDENTIAL
  }, null, baseUrl);
  assert.equal(succeeded.status, 200);
  assert.deepEqual(outcomes, ['user_login_failed', 'user_login_success']);
  assert.doesNotMatch(JSON.stringify(outcomes), /password|token|username|email|audit-user/i);
});


test('website logs authentication activity write failures without exposing account details', async t => {
  const captured = [];
  const append = fs.appendFileSync;
  t.mock.method(fs, 'appendFileSync', (file, contents, ...options) => {
    if (path.basename(file) === 'orient.log') {
      captured.push(JSON.parse(contents));
      return;
    }
    return append(file, contents, ...options);
  });
  const detail = 'private-website-audit-error-fixture';
  const { baseUrl } = await startServer(t, {
    recordAuthenticationOutcome() { return Promise.reject(new Error(detail)); }
  });
  const response = await postJson(baseUrl + '/api/owner/login', {
    username: 'Admin', password: BOOTSTRAP_CREDENTIAL
  }, null, baseUrl);
  assert.equal(response.status, 200);
  await response.arrayBuffer();
  assert.deepEqual(captured.map(({ level, message, code }) => ({ level, message, code })), [
    { level: 'ERROR', message: 'Authentication activity write failed', code: 'AUTHENTICATION_ACTIVITY_WRITE_FAILED' }
  ]);
  assert.equal(JSON.stringify(captured).includes(detail), false);
  assert.equal(JSON.stringify(captured).includes(BOOTSTRAP_CREDENTIAL), false);
});
