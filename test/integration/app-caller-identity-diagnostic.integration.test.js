'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { once } = require('node:events');
const { execFileSync } = require('node:child_process');

async function exercise() {
  const assert = require('node:assert/strict');
  const fs = require('node:fs');
  const { once } = require('node:events');
  const { randomUUID } = require('node:crypto');
  const { setTimeout: delay } = require('node:timers/promises');
  const { server, runtime } = require('./app.js');

  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const cookie = response => {
    const value = response.headers.get('set-cookie');
    assert.ok(value, 'expected session cookie');
    return value.split(';', 1)[0];
  };
  const post = (pathname, body, headers = {}) => fetch(origin + pathname, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body)
  });
  const get = async (pathname, session) => {
    const response = await fetch(origin + pathname, { headers: { Cookie: session } });
    const body = response.headers.get('content-type')?.includes('application/json')
      ? await response.json() : await response.text();
    return { status: response.status, body };
  };
  const login = await post('/api/owner/login', {
    username: 'Admin', password: process.env.ORIENT_OWNER_BOOTSTRAP_PASSWORD
  });
  assert.equal(login.status, 200);
  const { csrfToken } = await login.json();
  const rotation = await post('/api/owner/password', {
    password: 'owner-fixture-rotated-9X!', confirmPassword: 'owner-fixture-rotated-9X!'
  }, { Cookie: cookie(login), 'X-ORIENT-CSRF': csrfToken });
  assert.equal(rotation.status, 200);
  const ownerCookie = cookie(rotation);
  await rotation.arrayBuffer();
  const registration = await post('/api/auth/register', {
    username: 'IdentityFixtureUser', password: 'user-fixture-password-9X!'
  });
  assert.equal(registration.status, 201);
  await registration.arrayBuffer();
  const userCookie = cookie(registration);
  const me = await get('/api/auth/me', userCookie);
  assert.equal(me.status, 200);
  assert.equal(me.body.role, 'user');
  const accounts = await get('/api/owner/users', ownerCookie);
  assert.equal(accounts.status, 200);
  const userId = accounts.body.users.find(user => user.username === 'IdentityFixtureUser')?.id;
  assert.ok(userId);
  const valid = {
    executionId: randomUUID(), status: 'completed', userId,
    metadata: { tenantId: runtime.tenantId, userId }
  };
  const rawId = 'legacy-record-private-fixture';
  const rawUserId = 'legacy-user-private-fixture';
  const conflict = {
    ...valid, executionId: rawId, metadata: { ...valid.metadata, userId: rawUserId },
    result: { private: 'private-result-fixture' }
  };
  // Synthetic pre-contract records in a disposable runtime; never mutate production data.
  const { executions, db } = runtime.persistence;
  if (process.env.ORIENT_PERSISTENCE === 'sqlite') {
    for (const record of [valid, conflict]) db.run(
      'INSERT INTO executions(execution_id,payload,updated_at) VALUES (?,?,?)',
      [record.executionId, JSON.stringify(record), new Date().toISOString()]
    );
  } else {
    fs.writeFileSync(executions.filePath, JSON.stringify([valid, conflict]));
  }
  const task = await get('/api/v1/tasks/' + valid.executionId, userCookie);
  assert.equal(task.status, 200);
  assert.equal(task.body.task.id, valid.executionId);
  const rejected = await get('/api/v1/tasks/' + rawId, userCookie);
  assert.equal(rejected.status, 404);
  const absent = await get('/api/v1/tasks/' + randomUUID(), userCookie);
  assert.deepEqual(rejected, absent, 'conflict is indistinguishable from absence');
  const list = await get('/api/v1/tasks', userCookie);
  assert.equal(list.status, 200);
  assert.deepEqual(list.body.items.map(record => record.id), [valid.executionId]);
  const denied = await get('/owner/action-audit', userCookie);
  assert.equal(denied.status, 401);
  // Production app.js records asynchronously. Wait for the actual owner-only API,
  // not a mocked callback or a synchronous repository call.
  const deadline = Date.now() + 5000;
  let evidence;
  do {
    evidence = await get('/owner/action-audit', ownerCookie);
    assert.equal(evidence.status, 200);
    if (evidence.body.events.some(event => event.type === 'persistence.identity-conflict')) break;
    await delay(20);
  } while (Date.now() < deadline);
  const records = evidence.body.events.filter(event => event.type === 'persistence.identity-conflict');
  assert.ok(records.length > 0, 'expected a real identity conflict audit record');
  for (const event of records) {
    assert.equal(event.recordType, 'execution');
    assert.equal(event.recordId, null);
    assert.equal(event.code, 'PERSISTENCE_IDENTITY_CONFLICT');
  }
  assert.ok(!JSON.stringify(evidence).includes(userId), 'audit must omit caller identity');
  assert.doesNotMatch(JSON.stringify([task, rejected, list, denied]), /PERSISTENCE_IDENTITY_CONFLICT|persistence.identity-conflict/);
  assert.doesNotMatch(JSON.stringify([task, rejected, list, denied, evidence]),
    /legacy-(?:record|user)-private-fixture|private-result-fixture/);
  process.kill(process.pid, 'SIGTERM');
}

for (const mode of ['json', 'sqlite']) {
  test('production HTTP rejects conflicting legacy identity and records only redacted diagnostic (' + mode + ')', { timeout: 90000 }, async () => {
    const source = path.resolve(__dirname, '../..');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-caller-audit-'));
    const project = path.join(root, 'project');
    try {
      fs.cpSync(source, project, { recursive: true, filter(file) {
        const relative = path.relative(source, file);
        if (!relative) return true;
        const top = relative.split(path.sep)[0];
        return !['.git', 'node_modules', 'data', '.orient-data', 'coverage'].includes(top) && !top.startsWith('.env');
      } });
      if (fs.existsSync(path.join(source, 'node_modules'))) {
        fs.symlinkSync(path.join(source, 'node_modules'), path.join(project, 'node_modules'), 'junction');
      }
      const listener = net.createServer();
      listener.listen(0, '127.0.0.1');
      await once(listener, 'listening');
      const port = listener.address().port;
      await new Promise((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
      execFileSync(process.execPath, ['-e', '(' + exercise.toString() + ')().catch(error => { console.error(error); process.exit(1); });'], {
        cwd: project, timeout: 80000, maxBuffer: 2 * 1024 * 1024,
        env: {
          ...process.env, NODE_ENV: 'test', ORIENT_TEST_COMPOSITION: '1',
          ORIENT_OWNER_BOOTSTRAP_PASSWORD: 'owner-fixture-bootstrap-8Z!',
          ORIENT_OWNER_EMAIL: 'identity-fixture@orient.invalid',
          ORIENT_DATA_DIR: path.join(project, '.orient-data'),
          ORIENT_ACTION_AUDIT_DIRECTORY: path.join(root, 'audit'),
          ORIENT_PERSISTENCE: mode, ORIENT_PERSISTENCE_PROFILE: 'local',
          ORIENT_PERSISTENCE_CAPABILITIES: '', ORIENT_TENANT_ID: 'local',
          ORIENT_DATABASE_URL: '', DATABASE_URL: '', ORIENT_MODEL_PROVIDER: 'none',
          ORIENT_ALLOW_UNSANDBOXED: '', ORIENT_BROWSER_RUNTIME_ORIGIN: '',
          HOST: '127.0.0.1', PORT: String(port)
        }
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}
