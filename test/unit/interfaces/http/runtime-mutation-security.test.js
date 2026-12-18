'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const createServer = require('../../../../src/interfaces/http/server');
const OwnerAuthService = require('../../../../src/core/security/owner-auth-service');
const { createOwnerServer } = require('../../../../server');

const ownerCredential = ['temporary', 'owner', 'security', 'fixture'].join('-');

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  return 'http://127.0.0.1:' + server.address().port;
}

test('website mutation rejects a missing, foreign, or malformed Origin before processing its body', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-origin-fixture-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const { server } = createOwnerServer({ dataDir, bootstrapPassword: ownerCredential, log() {} });
  const base = await listen(t, server);
  for (const origin of [undefined, 'https://unrelated.example', base + '/path', base.replace('http:', 'https:')]) {
    const response = await fetch(base + '/api/auth/login', {
      method: 'POST',
      headers: origin ? { Origin: origin, 'Content-Type': 'application/json' } : { 'Content-Type': 'application/json' },
      body: '{'
    });
    assert.equal(response.status, 403, origin || 'missing origin');
    await response.arrayBuffer();
  }
});

for (const route of ['/api/v1/tasks', '/executions/task-one/cancel', '/executions/task-one/resume', '/agent', '/memory/add', '/memory/delete']) {
  test('requires valid owner CSRF before dispatching POST ' + route, async t => {
    let dispatched = 0;
    const dispatch = (_req, res) => {
      dispatched++;
      res.writeHead(204).end();
    };
    const ownerAuth = new OwnerAuthService({ password: ownerCredential });
    const login = await ownerAuth.login({ password: ownerCredential });
    const server = createServer({
      memoryRoutes: { add: dispatch, delete: dispatch },
      agentRoutes: { createTask: dispatch, cancel: dispatch, resume: dispatch, execute: dispatch },
      ownerAuth
    });
    const base = await listen(t, server);
    const headers = {
      Cookie: 'orient_owner_session=' + login.token,
      Origin: base,
      'Content-Type': 'application/json'
    };
    for (const token of [undefined, 'invalid-csrf-fixture']) {
      const response = await fetch(base + route, {
        method: 'POST',
        headers: token ? { ...headers, 'X-ORIENT-CSRF': token } : headers,
        body: '{}'
      });
      assert.equal(response.status, 403, token || 'missing CSRF token');
      assert.equal((await response.json()).code, 'OWNER_CSRF_REJECTED');
      assert.equal(dispatched, 0);
    }
    const accepted = await fetch(base + route, {
      method: 'POST',
      headers: { ...headers, 'X-ORIENT-CSRF': login.csrfToken },
      body: '{}'
    });
    assert.equal(accepted.status, 204);
    assert.equal(dispatched, 1);
  });
}

test('native memory form accepts a single session CSRF field and rejects duplicate fields', async t => {
  const ownerAuth = new OwnerAuthService({ password: ownerCredential });
  const login = await ownerAuth.login({ password: ownerCredential });
  let dispatched = 0;
  const server = createServer({
    ownerAuth,
    memoryRoutes: {
      add(_req, res, body) {
        dispatched += 1;
        assert.equal(new URLSearchParams(body).get('text'), 'memory fixture');
        res.writeHead(204).end();
      }
    }
  });
  const base = await listen(t, server);
  const headers = { Cookie: 'orient_owner_session=' + login.token, Origin: base };
  const validForm = new URLSearchParams({ _csrf: login.csrfToken, text: 'memory fixture' });
  const duplicateForm = new URLSearchParams(validForm);
  duplicateForm.append('_csrf', login.csrfToken);

  const rejected = await fetch(base + '/memory/add', { method: 'POST', headers, body: duplicateForm });
  assert.equal(rejected.status, 403);
  assert.equal((await rejected.json()).code, 'OWNER_CSRF_REJECTED');
  assert.equal(dispatched, 0);

  const accepted = await fetch(base + '/memory/add', { method: 'POST', headers, body: validForm });
  assert.equal(accepted.status, 204);
  assert.equal(dispatched, 1);
});
