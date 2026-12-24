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
  const path = require('node:path');
  const { createHash } = require('node:crypto');
  const { once } = require('node:events');
  const { chromium } = require('playwright');
  const { server, runtime, modelRouter } = require('./app.js');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const post = (url, body, headers = {}) => fetch(origin + url, {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body), redirect: 'manual'
  });
  const cookie = r => r.headers.get('set-cookie').split(';', 1)[0];
  const get = (url, session, headers = {}) => fetch(origin + url, {
    headers: { Cookie: session || '', ...headers }, redirect: 'manual'
  });
  const digest = data => createHash('sha256').update(data).digest('hex');
  const login = await post('/api/owner/login', { username: 'Admin', password: process.env.ORIENT_OWNER_BOOTSTRAP_PASSWORD });
  assert.equal(login.status, 200);
  const rotation = await post('/api/owner/password', {
    password: 'fixture-rotated-owner-9X!', confirmPassword: 'fixture-rotated-owner-9X!'
  }, { Cookie: cookie(login), 'X-ORIENT-CSRF': (await login.json()).csrfToken });
  assert.equal(rotation.status, 200);
  const owner = cookie(rotation);
  const ownerCsrf = (await rotation.json()).csrfToken;
  const userPassword = 'fixture-user-password-9X!';
  const users = {};
  for (const name of ['CallerFixtureA', 'CallerFixtureB']) {
    const registration = await post('/api/auth/register', { username: name, password: userPassword });
    assert.equal(registration.status, 201);
    const userLogin = await post('/api/auth/login', { username: name, password: userPassword });
    assert.equal(userLogin.status, 200);
    users[name] = { cookie: cookie(userLogin) };
    assert.equal((await (await get('/api/auth/me', users[name].cookie)).json()).role, 'user');
  }
  const accounts = await (await get('/api/owner/users', owner)).json();
  for (const [name, user] of Object.entries(users)) {
    user.id = accounts.users.find(row => row.username === name).id;
  }
  const a = users.CallerFixtureA, b = users.CallerFixtureB;
  const firstPage = await get('/user/chat', a.cookie);
  assert.equal(firstPage.status, 200, 'regular account can open its own chat');
  const { sessionTag } = await (await get('/user/chat/session', a.cookie)).json();
  const tag = { 'X-Orient-User-Chat-Session': sessionTag };
  assert.deepEqual((await (await get('/user/chat/tasks', a.cookie, tag)).json()).items, []);
  const browser = await chromium.launch(process.env.ORIENT_TEST_CHROMIUM_EXECUTABLE
    ? { headless: true, executablePath: process.env.ORIENT_TEST_CHROMIUM_EXECUTABLE } : { headless: true });
  try {
    const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    const requests = [];
    page.on('request', r => requests.push({ method: r.method(), path: new URL(r.url()).pathname }));
    async function browserLogin(name) {
      await page.goto(origin + '/auth');
      await page.getByLabel('البريد الإلكتروني أو اسم المستخدم').fill(name);
      await page.getByLabel('كلمة المرور', { exact: true }).fill(userPassword);
      await page.locator('#submit').click();
      await page.waitForURL('**/account.html');
      await page.locator('#userChat').click();
      await page.waitForURL('**/user/chat');
      await page.locator('#message:enabled').waitFor();
    }
    await browserLogin('CallerFixtureA');
    await page.locator('#list').click();
    await page.getByText('لا توجد مهام في حسابك.', { exact: true }).waitFor();

    const { executions, events, db } = runtime.persistence;
    const record = (id, userId, tenantId = runtime.tenantId, metadataUserId = userId) => ({
      executionId: id, requestId: 'request-' + id, status: 'completed', userId,
      metadata: { tenantId, userId: metadataUserId }, result: { private: 'fixture-private-' + id },
      startedAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:01Z'
    });
    // Synthetic legacy records in an isolated real Runtime, not a user creation grant.
    const records = [record('fixture-a', a.id), record('fixture-b', b.id),
      record('fixture-owner', runtime.userId), record('fixture-foreign-tenant', a.id, 'foreign-tenant'),
      record('fixture-conflict', a.id, runtime.tenantId, b.id), record('fixture-unowned', undefined)];
    if (process.env.ORIENT_PERSISTENCE === 'sqlite') {
      for (const row of records) db.run('INSERT INTO executions(execution_id,payload,updated_at) VALUES (?,?,?)',
        [row.executionId, JSON.stringify(row), row.updatedAt]);
    } else {
      fs.writeFileSync(executions.filePath, JSON.stringify(records));
    }
    const snapshot = () => {
      if (db) {
        const tables = db.query("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name");
        return digest(JSON.stringify(tables.map(({ name }) =>
          [name, db.query('SELECT * FROM "' + name.replaceAll('"', '""') + '" ORDER BY rowid')])));
      }
      const directory = path.dirname(executions.filePath);
      return digest(JSON.stringify(fs.readdirSync(directory).sort().filter(name => name.endsWith('.json'))
        .map(name => [name, digest(fs.readFileSync(path.join(directory, name)))])));
    };
    const before = snapshot();
    const ownerHistory = path.join(process.env.ORIENT_DATA_DIR, 'owner-chat-conversation.json');
    const ownerHistoryHash = () => fs.existsSync(ownerHistory) ? digest(fs.readFileSync(ownerHistory)) : null;
    const ownerHistoryBefore = ownerHistoryHash();
    const counters = { taskReads: 0, eventReads: 0, mutations: 0 };
    const spy = (obj, key, counter) => {
      if (typeof obj?.[key] !== 'function') return;
      const original = obj[key];
      obj[key] = function (...args) { counters[counter]++; return original.apply(this, args); };
    };
    spy(executions, 'findById', 'taskReads');
    spy(executions, 'findPage', 'taskReads');
    spy(executions, 'findAll', 'taskReads');
    spy(events, 'findByExecutionId', 'eventReads');
    for (const [repo, methods] of [[executions, ['insert','update','delete']], [events, ['append','appendMany','clear']],
      [runtime.persistence.idempotency, ['reserve','complete','delete']], [runtime.persistence.checkpoints, ['save','delete']],
      [runtime.persistence.approvals, ['save','consume']], [runtime, ['execute','resume','cancel']]]) {
      for (const method of methods) spy(repo, method, 'mutations');
    }
    spy(runtime.toolRegistry, 'execute', 'mutations');
    spy(modelRouter, 'complete', 'mutations');
    spy(modelRouter, 'completeStream', 'mutations');
    const pageList = async session => {
      const binding = await (await get('/user/chat/session', session)).json();
      const response = await get('/user/chat/tasks', session, { 'X-Orient-User-Chat-Session': binding.sessionTag });
      assert.equal(response.status, 200);
      return (await response.json()).items.map(row => row.id);
    };
    assert.deepEqual(await pageList(a.cookie), ['fixture-a']);
    assert.deepEqual(await pageList(b.cookie), ['fixture-b']);
    assert.deepEqual((await (await get('/api/v1/tasks', owner)).json()).items.map(row => row.id), ['fixture-owner']);
    const deniedBefore = { ...counters };
    for (const denied of ['', owner, a.cookie + '; ' + b.cookie, a.cookie + '; ' + owner, b.cookie]) {
      assert.equal((await get('/user/chat/tasks', denied, tag)).status, 401);
    }
    assert.equal((await get('/user/chat/tasks', a.cookie, { ...tag, Origin: 'https://foreign.invalid' })).status, 403);
    assert.equal((await post('/api/v1/tasks', { goal: 'must not execute' }, { Cookie: a.cookie })).status, 401);
    assert.equal((await get('/owner/chat/history', a.cookie)).status, 401);
    assert.deepEqual(counters, deniedBefore);
    const foreign = await get('/api/v1/tasks/fixture-b', a.cookie);
    const missing = await get('/api/v1/tasks/fixture-missing', a.cookie);
    assert.equal(foreign.status, 404); assert.equal(missing.status, 404);
    assert.equal(await foreign.text(), await missing.text());
    const eventBefore = counters.eventReads;
    assert.equal((await get('/api/v1/tasks/fixture-b/events', a.cookie)).status, 404);
    assert.equal(counters.eventReads, eventBefore);

    const browserStart = requests.length;
    await page.locator('#list').click();
    await page.getByText('fixture-a · completed', { exact: true }).waitFor();
    assert.doesNotMatch(await page.locator('#transcript').innerText(), /fixture-b|fixture-owner|fixture-private/);
    async function send(text, reply) {
      const replies = page.locator('#transcript .reply');
      const count = await replies.count();
      await page.locator('#message').fill(text);
      await page.locator('#send').click();
      await page.waitForFunction(previous => document.querySelectorAll('#transcript .reply').length === previous + 1, count);
      assert.equal((await replies.last().innerText()).replace(/\s+/g, ' ').trim(), reply);
      await page.locator('#send:enabled').waitFor();
    }
    await send('حالة fixture-a', 'المهمة: fixture-a الحالة: completed');
    await send('حالة fixture-b', 'المهمة ليست ضمن أول 100 مهمة معروضة.');
    await send('حالة fixture-missing', 'المهمة ليست ضمن أول 100 مهمة معروضة.');
    const noRead = counters.taskReads;
    await send('احجز لي فندقًا', 'الإجابات العامة وتنفيذ الطلبات غير متاحين بعد.');
    assert.equal(counters.taskReads, noRead);
    assert.ok(requests.slice(browserStart).every(r => r.method === 'GET' &&
      ['/user/chat/session', '/user/chat/tasks'].includes(r.path)));
    assert.deepEqual(await page.evaluate(() => [localStorage.length, sessionStorage.length]), [0, 0]);
    await page.locator('#logout').click();
    await page.waitForURL('**/auth');
    await browserLogin('CallerFixtureB');
    await page.locator('#list').click();
    await page.getByText('fixture-b · completed', { exact: true }).waitFor();
    assert.doesNotMatch(await page.locator('#transcript').innerText(), /fixture-a|احجز لي فندقًا/);
    // Replace the cookie without navigation: the stale UI must never issue a
    // task-list read for the replacement account.
    await context.addCookies([{ name: 'orient_user_session', value: a.cookie.split('=', 2)[1],
      url: origin, httpOnly: true, sameSite: 'Strict' }]);
    const changedBefore = counters.taskReads;
    await page.locator('#list').click();
    await page.waitForURL('**/auth');
    assert.equal(counters.taskReads, changedBefore);
    const authBefore = { ...counters };
    const rotateUser = await post('/api/auth/password', {
      currentPassword: userPassword, password: 'fixture-rotated-user-8X!', confirmPassword: 'fixture-rotated-user-8X!'
    }, { Cookie: a.cookie });
    assert.equal(rotateUser.status, 200);
    assert.equal((await get('/user/chat/tasks', a.cookie, tag)).status, 401);
    const disabled = await fetch(origin + '/api/owner/users/' + b.id, {
      method: 'PATCH', headers: { Origin: origin, 'Content-Type': 'application/json', Cookie: owner, 'X-ORIENT-CSRF': ownerCsrf },
      body: JSON.stringify({ disabled: true })
    });
    assert.equal(disabled.status, 200);
    assert.equal((await get('/user/chat/session', b.cookie)).status, 401);
    assert.deepEqual(counters, authBefore);
    assert.equal(counters.mutations, 0);
    assert.equal(snapshot(), before, 'task storage must remain unchanged');
    assert.equal(ownerHistoryHash(), ownerHistoryBefore, 'owner history must remain unchanged');
    await context.close();
  } finally {
    await browser.close();
  }
  process.kill(process.pid, 'SIGTERM');
}

for (const mode of ['json', 'sqlite']) {
  test('real account chat reads only scoped task summaries, no task writes (' + mode + ')', { timeout: 90000 }, async () => {
    const source = path.resolve(__dirname, '../..');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-user-chat-integration-'));
    try {
      const project = path.join(root, 'project');
      fs.cpSync(source, project, { recursive: true, filter(file) {
        const top = path.relative(source, file).split(path.sep)[0];
        return !['.git','node_modules','data','.orient-data','coverage','artifacts'].includes(top) && !top.startsWith('.env');
      } });
      if (fs.existsSync(path.join(source, 'node_modules'))) {
        fs.symlinkSync(path.join(source, 'node_modules'), path.join(project, 'node_modules'), 'junction');
      }
      const portProbe = net.createServer();
      portProbe.listen(0, '127.0.0.1');
      await once(portProbe, 'listening');
      const port = portProbe.address().port;
      await new Promise(resolve => portProbe.close(resolve));
      assert.doesNotThrow(() => execFileSync(process.execPath,
        ['-e', '(' + exercise.toString() + ')().catch(error => { console.error(error); process.exit(1); });'],
        { cwd: project, timeout: 80000, maxBuffer: 2 * 1024 * 1024, env: {
          ...process.env, NODE_ENV: 'test', ORIENT_TEST_COMPOSITION: '1',
          ORIENT_OWNER_BOOTSTRAP_PASSWORD: 'fixture-bootstrap-owner-8Z!',
          ORIENT_OWNER_EMAIL: 'user-chat-fixture@orient.invalid',
          ORIENT_DATA_DIR: path.join(project, '.orient-data'), ORIENT_ACTION_AUDIT_DIRECTORY: path.join(root, 'audit'),
          ORIENT_PERSISTENCE: mode, ORIENT_PERSISTENCE_PROFILE: 'local', ORIENT_PERSISTENCE_CAPABILITIES: '',
          ORIENT_TENANT_ID: 'local', ORIENT_DATABASE_URL: '', DATABASE_URL: '',
          ORIENT_MODEL_PROVIDER: 'none', ORIENT_ALLOW_UNSANDBOXED: '', ORIENT_BROWSER_RUNTIME_ORIGIN: '',
          HOST: '127.0.0.1', PORT: String(port)
        } }), 'real Runtime and Chromium must pass');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}
