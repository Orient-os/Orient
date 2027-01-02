'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'),
  path = require('node:path'),
  os = require('node:os');
const { execFileSync } = require('node:child_process');
const { once } = require('node:events');

async function actual() {
  const assert = require('node:assert/strict');
  const { randomBytes } = require('node:crypto');
  const { server, runtime } = require('./app.js');
  await require('node:events').once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const base = '/api/v1/user/chat',
    personal = base + '/personal';
  const get = (p, headers = {}) => fetch(origin + p, { headers, redirect: 'manual' });
  const post = (p, body, headers = {}) =>
    fetch(origin + p, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
      redirect: 'manual'
    });
  const page = await get('/assistant');
  if (process.env.ORIENT_PERSONAL_UI_ENABLED !== '1' || process.env.ORIENT_ANSWER_ONLY_ENABLED !== '1') {
    assert.notEqual(page.status, 200);
    assert.notEqual((await get('/')).headers.get('location'), '/assistant');
    assert.equal((await post(personal, { kind: 'history' })).status, 404);
    process.kill(process.pid, 'SIGTERM');
    return;
  }
  assert.equal((await get('/')).headers.get('location'), '/assistant');
  assert.equal(page.status, 200, 'the main app must serve the opt-in personal assistant');
  assert.match(page.headers.get('content-security-policy'), /connect-src 'self'/);
  assert.match(await page.text(), /\/assistant\/ui\.js/);
  assert.equal((await get('/assistant', { Origin: 'https://example.invalid' })).status, 403);
  assert.equal((await get('/assistant?extra=1')).status, 404);
  const js = await (await get('/assistant/ui.js')).text();
  assert.match(js, /\/api\/v1\/user\/chat/);
  assert.doesNotMatch(
    js,
    /\/owner\/|\/api\/v1\/tasks|localStorage|sessionStorage|orient_owner_session|demo@orient/
  );
  const userPass = randomBytes(30).toString('hex');
  async function user(username) {
    const reg = await post('/api/auth/register', { username, password: userPass });
    assert.equal(reg.status, 201);
    const headers = { Cookie: reg.headers.get('set-cookie').split(';')[0] };
    const s = await (await get(base + '/session', headers)).json();
    assert.equal(s.answerReady, false);
    headers['X-Orient-User-Chat-Session'] = s.sessionTag;
    headers['X-Orient-CSRF'] = s.csrfToken;
    assert.equal((await post(personal, { kind: 'history' }, headers)).status, 409);
    const init = await post(base + '/initialize', {}, headers);
    assert.equal(init.status, 200);
    headers['X-Orient-User-Chat-Init'] = (await init.json()).initTag;
    return headers;
  }
  const a = await user('AlphaTest'),
    b = await user('BetaTest');
  assert.equal((await post(personal, { kind: 'history' })).status, 401);
  assert.equal(
    (await post(personal, { kind: 'history' }, { ...a, 'X-Orient-CSRF': 'x'.repeat(43) })).status,
    403
  );
  assert.equal((await post(personal, { kind: 'history' }, { ...a, Cookie: b.Cookie })).status, 401);
  assert.equal(
    (await post(personal, { kind: 'history' }, { ...a, Cookie: a.Cookie + '; orient_owner_session=invalid' }))
      .status,
    401
  );
  assert.equal((await post(personal, { kind: 'history', userId: 'other' }, a)).status, 400);
  assert.equal((await post(personal, { kind: 'send', input: 'do it', lang: 'en' }, a)).status, 400);
  assert.equal((await post(personal, { kind: 'plan', input: 'a'.repeat(4001), lang: 'en' }, a)).status, 400);
  assert.equal(
    (await post(personal, { kind: 'calendar', input: 'event', start: 'not a date' }, a)).status,
    400
  );
  const personalReq = (body, session = a) => post(personal, body, session);
  const files = 'files';
  const listFiles = async (session = a) => {
    const res = await personalReq({ kind: files }, session);
    assert.equal(res.status, 200);
    return (await res.json()).items;
  };
  assert.deepEqual(await listFiles(), []);
  const create = { kind: 'save', title: 'يومي', input: '☐ المراجعة' };
  const saved = await (await personalReq(create)).json();
  assert.equal(saved.code, 'WORKSPACE_SAVED');
  const fileId = saved.item.id;
  const open = { kind: 'file', id: fileId };
  const remove = { kind: 'remove', id: fileId, revision: '1' };
  const update = { ...create, id: fileId, revision: '1', input: '☑ المراجعة' };
  assert.equal((await personalReq(open, b)).status, 404);
  assert.equal((await personalReq(remove, b)).status, 404);
  assert.equal((await personalReq(update, b)).status, 404);
  assert.deepEqual(await listFiles(b), []);
  assert.equal((await personalReq({ ...open, userId: 'a' }, b)).status, 400);
  assert.equal((await personalReq({ ...open, id: '../../owner.json' })).status, 400);
  assert.equal((await personalReq({ ...create, input: 'x'.repeat(8001) })).status, 400);
  assert.equal((await personalReq({ ...create, title: '\n' })).status, 400);
  assert.equal((await personalReq(create, { ...a, Cookie: b.Cookie })).status, 401);
  assert.equal((await personalReq(create, { ...a, 'X-Orient-CSRF': '-'.repeat(43) })).status, 403);
  assert.deepEqual(
    (await listFiles()).map((r) => r.title),
    ['يومي']
  );
  assert.ok(!('input' in (await listFiles())[0]));
  const login = await post('/api/auth/login', { username: 'AlphaTest', password: userPass });
  const c = { Cookie: login.headers.get('set-cookie').split(';')[0] };
  const s = await (await get(base + '/session', c)).json();
  c['X-Orient-User-Chat-Session'] = s.sessionTag;
  c['X-Orient-CSRF'] = s.csrfToken;
  c['X-Orient-User-Chat-Init'] = (await (await post(base + '/initialize', {}, c)).json()).initTag;
  assert.equal((await (await personalReq(open, c)).json()).item.input, create.input);
  assert.deepEqual(
    (await Promise.all([personalReq(update, c), personalReq(update)])).map((r) => r.status).sort(),
    [200, 409]
  );
  assert.equal((await personalReq(remove, c)).status, 409);
  assert.equal((await (await personalReq(open)).json()).item.input, update.input);
  assert.equal((await personalReq({ ...remove, revision: '2' }, c)).status, 200);
  assert.deepEqual(await listFiles(), []);
  assert.equal((await personalReq(open)).status, 404);
  const ask = { kind: 'ask', input: 'متى صيانة الوحدة؟' };
  const visit = await (
    await personalReq({ kind: 'save', title: 'الصيانة', input: 'الموقع الثاني\nصيانة الوحدة يوم الأحد.' })
  ).json();
  const matches = await (await personalReq(ask, c)).json();
  assert.equal(matches.code, 'WORKSPACE_MATCHES');
  assert.equal(matches.hits[0].id, visit.item.id);
  assert.equal(matches.hits[0].line, 2);
  assert.deepEqual((await (await personalReq(ask, b)).json()).hits, []);
  assert.equal((await personalReq({ ...ask, tenantId: 'other' })).status, 400);
  assert.equal((await personalReq(ask, { ...a, 'X-Orient-CSRF': 'x'.repeat(43) })).status, 403);
  assert.equal((await personalReq(ask, { ...a, Cookie: b.Cookie })).status, 401);
  const date = '2026-12-26';
  const readPlan = async (session) =>
    (await (await personalReq({ kind: 'day', date }, session)).json()).items;
  assert.equal((await personalReq({ kind: 'save-day', date, input: '☐ اختبار الضغط' })).status, 200);
  const [entry] = await readPlan(c);
  const change = { kind: 'check', id: entry.id, revision: '1', index: '0', checked: '1' };
  assert.equal((await personalReq(change, b)).status, 404);
  assert.deepEqual(await readPlan(b), []);
  assert.deepEqual(
    (await Promise.all([personalReq(change, c), personalReq(change)])).map((r) => r.status).sort(),
    [200, 409]
  );
  assert.equal((await readPlan(c))[0].entries[0].done, true);
  await personalReq({ kind: 'remove', id: entry.id, revision: '2' });
  await personalReq({ kind: 'remove', id: visit.item.id, revision: '1' });
  const pageA = await (await get('/user/chat/session', a)).json();
  const tasks = await get('/user/chat/tasks?limit=100', {
    Cookie: a.Cookie,
    'X-Orient-User-Chat-Session': pageA.sessionTag
  });
  assert.equal(tasks.status, 200);
  assert.deepEqual((await tasks.json()).items, []);
  const original = runtime.preparePersonalDraft.bind(runtime);
  let calls = 0,
    principal;
  runtime.preparePersonalDraft = (...args) => {
    calls++;
    principal = args[0];
    return original(...args);
  };
  const plan = await (await post(personal, { kind: 'plan', lang: 'ar', input: 'زيارة، صيانة' }, a)).json();
  assert.equal(plan.code, 'PERSONAL_DRAFT');
  assert.equal(plan.text, '☐ زيارة\n☐ صيانة');
  const letter = await (
    await post(personal, { kind: 'letter', lang: 'en', input: 'confirm my visit' }, a)
  ).json();
  assert.match(letter.text, /confirm my visit/);
  const summary = await (
    await post(personal, { kind: 'summary', lang: 'en', input: 'One two three.' }, a)
  ).json();
  assert.match(summary.text, /3 words/);
  const cal = await (
    await post(personal, { kind: 'calendar', start: '2027-01-02T10:30:00.000Z', input: 'صيانة' }, a)
  ).json();
  assert.match(cal.text, /BEGIN:VCALENDAR/);
  assert.match(cal.text, /DTSTART:20270102T103000Z/);
  assert.equal(calls, 4);
  assert.deepEqual((await (await post(personal, { kind: 'history' }, a)).json()).items, []);
  const ticket = await (await post(base + '/tickets', { kind: 'create' }, a)).json();
  const input = 'ما معنى الاختبار اليومي؟';
  const turn = await (
    await post(base + '/turns', { kind: 'create', ticket: ticket.ticket, input }, a)
  ).json();
  assert.equal(turn.code, 'LOCAL_MODEL_NOT_READY');
  assert.equal(turn.state, 'FAILED');
  assert.ok(!('answer' in turn));
  const ref = { kind: 'open', conversationId: turn.conversationId };
  assert.equal((await post(personal, ref, b)).status, 404);
  assert.deepEqual((await (await post(personal, { kind: 'history' }, b)).json()).items, []);
  const own = await (await post(personal, ref, a)).json();
  assert.equal(own.turns[0].input, input);
  assert.equal(own.turns[0].state, 'FAILED');
  assert.ok(!('answer' in own.turns[0]));
  const list = await (await post(personal, { kind: 'history' }, a)).json();
  assert.equal(list.items.length, 1);
  assert.equal(list.items[0].id, turn.conversationId);
  const { userId, tenantId } = principal;
  const ids = ['waiting', 'approved', 'blocked', 'fallback', 'terminal', 'failed-personal', 'other', 'foreign', 'mixed'];
  const records = ids.map((id) => ({
    executionId: id,
    requestId: 'req-' + id,
    userId: id === 'other' ? 'fixture-b' : userId,
    status: id === 'terminal' ? 'completed' : id === 'failed-personal' ? 'failed' : 'running',
    updatedAt: new Date().toISOString(),
    input: 'private-content',
    result: 'internal-result',
    currentStep: 'never-return-this',
    metadata: {
      tenantId: id === 'foreign' ? 'not-here' : tenantId,
      userId: id === 'other' || id === 'mixed' ? 'fixture-b' : userId,
      pendingStepInputs: { 1: { operationId: 'op' } },
      ...(id === 'failed-personal' ? { projectOutcome: { kind: 'rolled_back', receiptRef: 'b'.repeat(64) } } : {}),
      ...(['blocked', 'terminal', 'foreign', 'mixed', 'other'].includes(id)
        ? { recovery: { status: 'recovery_blocked', reason: { code: 'SENSITIVE_INTERNAL_REASON' } } }
        : {})
    },
    ...(id === 'fallback'
      ? { cancellationReason: 'approval_recovery_blocked:SENSITIVE_INTERNAL_REASON' }
      : {}),
    events: [
      {
        type: 'approval.challenge.persisted',
        data: { executionId: id, approvalId: 'approval-' + id, step: 1, operationId: 'op', planRevision: 1 }
      }
    ]
  }));
  const { db, executions, approvals } = runtime.persistence;
  // Seed malformed persisted payloads directly. The SQLite storage key is
  // deliberately separate from the personal task ID inside each payload.
  const at = (seconds) => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)).toISOString();
  // Enough hidden rows to trigger a false Next button on the 20-row UI.
  const invalid = [undefined, 'bad/private', '', 'x'.repeat(201), 42];
  const broken = Array.from({ length: 20 }, (_, i) => ({
    ...records[5],
    executionId: invalid[i % invalid.length],
    updatedAt: at(40 - i * 2),
    ...(i === 2 ? { id: 'never-use-this-fallback' } : {})
  }));
  const stored = [];
  const addFixture = (rows, malformed = false) => {
    if (db) {
      for (const [index, row] of rows.entries())
        db.run('INSERT INTO executions(execution_id,payload,updated_at) VALUES (?,?,?)', [
          malformed ? 'malformed-key-' + index : row.executionId,
          JSON.stringify(row),
          row.updatedAt
        ]);
    } else {
      stored.push(...rows);
      require('node:fs').writeFileSync(executions.filePath, JSON.stringify(stored));
    }
  };
  const taskPage = async (offset, expected, count) => {
    const response = await get('/user/chat/tasks?limit=2&offset=' + offset, {
      Cookie: a.Cookie,
      'X-Orient-User-Chat-Session': pageA.sessionTag
    });
    assert.equal(response.status, 200);
    const payload = await response.json();
    assert.deepEqual(payload.page, { limit: 2, offset, total: count });
    assert.deepEqual(payload.items.map((item) => item.id), expected);
    assert.doesNotMatch(JSON.stringify(payload), /private|malformed|never-use|internal-result/);
  };
  addFixture(broken, true);
  await taskPage(0, [], 0);
  await taskPage(2, [], 0);
  records.forEach((row, i) => { row.updatedAt = at(39 - i * 2); });
  addFixture(records);
  for (const id of ['waiting', 'approved']) {
    const decision =
      id === 'approved'
        ? { status: 'approved', actorId: 'private-actor', decidedAt: new Date().toISOString() }
        : null;
    await approvals.save(
      {
        approvalId: 'approval-' + id,
        executionId: id,
        userId,
        tenantId,
        step: 1,
        planRevision: 1,
        tool: 'internal-tool',
        capability: 'private',
        used: false,
        metadata: { userId, tenantId, decision },
        decision,
        issuedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 120000).toISOString()
      },
      { tenantId, persistencePrincipal: principal }
    );
  }
  const listTasks = async (headers) => {
    const { sessionTag } = await (await get('/user/chat/session', headers)).json();
    const r = await get('/user/chat/tasks', {
      Cookie: headers.Cookie,
      'X-Orient-User-Chat-Session': sessionTag
    });
    assert.equal(r.status, 200);
    return (await r.json()).items;
  };
  await taskPage(0, ['waiting', 'approved'], 6);
  await taskPage(2, ['blocked', 'fallback'], 6);
  await taskPage(4, ['terminal', 'failed-personal'], 6);
  await taskPage(6, [], 6);
  const items = await listTasks(a);
  const durable = process.env.ORIENT_PERSISTENCE_CAPABILITIES === 'approval.durable';
  assert.deepEqual(Object.fromEntries(items.map((i) => [i.id, i.status])), {
    waiting: durable ? 'awaiting_approval' : 'unknown',
    approved: durable ? 'approved_waiting_resume' : 'unknown',
    blocked: 'recovery_blocked',
    fallback: 'recovery_blocked',
    terminal: 'completed',
    'failed-personal': 'failed'
  });
  const failedPersonal = items.filter(item => item.id === 'failed-personal');
  assert.equal(failedPersonal.length, 1);
  assert.deepEqual(Object.keys(failedPersonal[0]).sort(), ['id', 'status', 'updatedAt']);
  assert.equal(failedPersonal[0].status, 'failed');
  assert.doesNotMatch(JSON.stringify(items), /receiptRef|projectOutcome|rolled_back/);
  assert.doesNotMatch(
    JSON.stringify(items),
    /SENSITIVE|private|never-return|internal|approval-|foreign|mixed|other/
  );
  assert.deepEqual(await listTasks(b), []);
  assert.equal((await post('/api/v1/tasks', { goal: 'no creation' }, a)).status, 401);
  if (durable && process.env.ORIENT_REQUIRE_BROWSER_TESTS === '1') {
    const { chromium } = require('playwright');
    const browser = await chromium.launch({
      headless: true,
      ...(process.env.ORIENT_TEST_CHROMIUM_EXECUTABLE
        ? { executablePath: process.env.ORIENT_TEST_CHROMIUM_EXECUTABLE }
        : {})
    });
    try {
      const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true });
      const page = await context.newPage();
      page.setDefaultTimeout(4500);
      const errors = [],
        requests = [];
      page.on('pageerror', (e) => errors.push(e.message));
      page.on('request', (r) => requests.push(new URL(r.url())));
      const snap = async (name) => {
        if (process.env.PERSONAL_QA_PATH && process.env.ORIENT_PERSISTENCE === 'json') {
          await page.evaluate(() => document.fonts.ready);
          await page.screenshot({
            path: process.env.PERSONAL_QA_PATH + '/' + name + '.png',
            animations: 'disabled'
          });
        }
      };
      const tap = (s) =>
        page
          .locator(s + ':visible')
          .first()
          .click();
      const action = (key) => tap('[data-do="' + key + '"]');
      const type = (s, v) => page.locator(s).fill(v);
      const check = async () =>
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      await page.goto(origin + '/assistant');
      await page.locator('#username').waitFor();
      await check();
      await snap('auth');
      await action('signup');
      await type('#username', 'Sandbox');
      await type('#password', userPass);
      await page.locator('#consent').check();
      await tap('#auth-submit');
      await page.locator('#prompt').waitFor();
      await check();
      await snap('home');
      await action('plan');
      await type('#prompt', 'شراء الدواء، قراءة كتاب');
      await tap('#send');
      await page.getByText('☐ شراء الدواء', { exact: false }).first().waitFor();
      await check();
      await snap('plan');
      // Seed real runtime tasks for this browser account, distinct from AlphaTest.
      assert.notEqual(principal.userId, userId);
      addFixture(Array.from({ length: 21 }, (_, i) => ({
        executionId: 'sandbox-page-' + i,
        requestId: 'sandbox-page-request-' + i,
        userId: principal.userId,
        status: 'completed',
        updatedAt: at(100 + i),
        metadata: { tenantId: principal.tenantId, userId: principal.userId }
      })));

      await action('store:0');
      await type('#file-title', 'خطة السبت');
      await tap('#file-save');
      await page.locator('[data-do^="read:"]').first().waitFor();
      await check();
      await snap('workspace');
      const tablet = await browser.newContext({ viewport: { width: 768, height: 1024 }, hasTouch: true });
      const device = await tablet.newPage();
      device.setDefaultTimeout(6500);
      await device.goto(origin + '/assistant');
      await device.locator('#username').fill('Sandbox');
      await device.locator('#password').fill(userPass);
      await device.locator('#auth-submit').click();
      await device.locator('#prompt').waitFor();
      await device.locator('[data-do="workspace"]:visible').first().click();
      await device.locator('[data-do^="read:"]').first().click();
      const body = device.locator('#file-body');
      assert.match(await body.inputValue(), /قراءة كتاب/);
      await body.fill('موعد في العاشرة');
      await device.locator('#file-save').click();
      await device.locator('[data-do^="read:"]').first().waitFor();
      await device.setViewportSize({ width: 1024, height: 768 });
      await device.evaluate(() => document.fonts.ready);
      assert.equal(await device.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      if (process.env.PERSONAL_QA_PATH && process.env.ORIENT_PERSISTENCE === 'json')
        await device.screenshot({ path: process.env.PERSONAL_QA_PATH + '/tablet.png' });
      await device.locator('[data-do="new"]:visible').first().click();
      await device.locator('#prompt').fill('رتب يومي: العمل، القراءة، المشي');
      await device.locator('#send').click();
      await device
        .getByText(/☐ العمل/)
        .first()
        .waitFor();
      await action('ask');
      await type('#prompt', 'ما الموعد؟');
      await tap('#send');
      await page.locator('[data-do^="cite:"]').first().waitFor();
      assert.match(await page.locator('.evidence').first().innerText(), /موعد في العاشرة/);
      await check();
      await snap('sources');
      await tap('[data-do^="cite:"]');
      assert.equal(await page.locator('#file-body').inputValue(), 'موعد في العاشرة');
      assert.equal(
        await page.locator('#file-body').evaluate((el) => el.value.slice(el.selectionStart, el.selectionEnd)),
        'موعد في العاشرة'
      );
      await action('workspace');
      await tap('[data-do^="read:"]');
      assert.equal(await page.locator('#file-body').inputValue(), 'موعد في العاشرة');
      await tap('[data-do="remove"]');
      await tap('[data-do="confirm-remove"]');
      await page.getByText('مساحتك جاهزة لأول ملف.', { exact: true }).waitFor();
      await action('chat');
      await tap('[data-do^="cite:"]');
      await page.locator('#toast.show').waitFor();
      assert.match(await page.locator('#toast').innerText(), /لم يعد متاحًا/);
      assert.equal(await page.locator('#file-body').count(), 0);
      // Hold an actual save request: subsequent reads must coalesce to the
      // latest deliberate navigation, and repeated writes must never replay.
      await page.locator('#orient[aria-busy="false"]').waitFor();
      const personalRoute = '**/api/v1/user/chat/personal';
      const isSaveDay = (request) => request.method() === 'POST' &&
        new URL(request.url()).pathname === '/api/v1/user/chat/personal' &&
        request.postDataJSON()?.kind === 'save-day';
      let releaseSave, saveRequests = 0, historyReads = 0;
      const saveGate = new Promise(resolve => { releaseSave = resolve; });
      const todayOffsets = [];
      let deferredAfterSave, deferredAfterRefresh;
      const observe = request => {
        const url = new URL(request.url());
        if (request.method() === 'GET' && url.pathname === '/user/chat/tasks')
          todayOffsets.push(Number(url.searchParams.get('offset')));
        if (url.pathname === '/api/v1/user/chat/personal' && request.method() === 'POST' &&
            request.postDataJSON()?.kind === 'history') historyReads++;
      };
      const holdSave = async route => {
        if (isSaveDay(route.request())) {
          saveRequests++;
          await saveGate;
        }
        await route.continue();
      };
      page.on('request', observe);
      await page.route(personalRoute, holdSave);
      const started = page.waitForRequest(isSaveDay);
      const savedResponse = page.waitForResponse(response => isSaveDay(response.request()));
      void started.catch(() => {});
      void savedResponse.catch(() => {});
      try {
        try {
          await action('today-add:0');
          await started;
          assert.equal(await page.locator('#orient').getAttribute('aria-busy'), 'true');
          await action('history');
          await action('today');
          await action('today-add:0');
          assert.deepEqual(todayOffsets, []);
          assert.equal(historyReads, 0);
          assert.equal(saveRequests, 1);
        } finally {
          releaseSave();
          await Promise.allSettled([savedResponse]);
        }
        assert.equal((await savedResponse).status(), 200);
        await page.locator('#orient[aria-busy="false"]').waitFor();
        deferredAfterSave = [...todayOffsets];
        assert.equal(historyReads, 0, 'superseded read must not run');
        assert.equal(saveRequests, 1, 'busy repeated save must never replay');
      } finally {
        page.off('request', observe);
        await page.unroute(personalRoute, holdSave);
      }

      // Only recover the fixture after recording the regression, so both
      // independent race cases can be exercised on the unchanged baseline.
      if (!deferredAfterSave.length) await action('today');
      await page.getByText('قراءة كتاب', { exact: true }).waitFor();
      await page.locator('#orient[aria-busy="false"]').waitFor();

      // Next is clicked during an actual in-flight refresh. Double click
      // means the same visible destination (offset 20), not two page advances.
      const tasksRoute = '**/user/chat/tasks?*';
      let releaseRefresh;
      const refreshGate = new Promise(resolve => { releaseRefresh = resolve; });
      const isRefresh = request => new URL(request.url()).pathname === '/user/chat/tasks' &&
        new URL(request.url()).searchParams.get('offset') === '0';
      const holdRefresh = async route => {
        if (isRefresh(route.request())) await refreshGate;
        await route.continue();
      };
      todayOffsets.length = 0;
      page.on('request', observe);
      await page.route(tasksRoute, holdRefresh);
      const refreshStarted = page.waitForRequest(isRefresh);
      const refreshResponse = page.waitForResponse(response => isRefresh(response.request()));
      void refreshStarted.catch(() => {});
      void refreshResponse.catch(() => {});
      try {
        try {
          await action('refresh');
          await refreshStarted;
          await action('next');
          await action('next');
          assert.deepEqual(todayOffsets, [0]);
        } finally {
          releaseRefresh();
          await Promise.allSettled([refreshResponse]);
        }
        assert.equal((await refreshResponse).status(), 200);
        await page.locator('#orient[aria-busy="false"]').waitFor();
        deferredAfterRefresh = [...todayOffsets];
        if (deferredAfterRefresh.length === 2) {
          await page.locator('[data-do="prev"]').waitFor();
          assert.equal(await page.locator('.task-status').count(), 1);
          assert.equal(await page.locator('[data-do="next"]').count(), 0);
        }
      } finally {
        page.off('request', observe);
        await page.unroute(tasksRoute, holdRefresh);
      }
      assert.deepEqual(
        { afterSave: deferredAfterSave, afterRefresh: deferredAfterRefresh },
        { afterSave: [0], afterRefresh: [0, 20] },
        'latest Today and Next navigation must execute exactly once without retrying a write'
      );
      await action('prev');
      await page.locator('[data-do="next"]').waitFor();
      await page.locator('#orient[aria-busy="false"]').waitFor();
      // A failed write must neither be replayed nor have its warning cleared
      // merely because a deliberately requested read runs next.
      let releaseFailed, failedChecks = 0;
      const failedGate = new Promise(resolve => { releaseFailed = resolve; });
      const isCheck = request => request.method() === 'POST' &&
        new URL(request.url()).pathname === '/api/v1/user/chat/personal' &&
        request.postDataJSON()?.kind === 'check';
      const failCheck = async route => {
        if (!isCheck(route.request())) return route.continue();
        failedChecks++;
        await failedGate;
        await route.fulfill({ status: 503, contentType: 'application/json', body: '{"code":"UNAVAILABLE"}' });
      };
      todayOffsets.length = 0;
      page.on('request', observe);
      await page.route(personalRoute, failCheck);
      const failedStarted = page.waitForRequest(isCheck);
      const failedResponse = page.waitForResponse(response => isCheck(response.request()));
      void failedStarted.catch(() => {});
      void failedResponse.catch(() => {});
      try {
        try {
          await page.locator('.task input').first().check();
          await failedStarted;
          await action('refresh');
        } finally {
          releaseFailed();
          await Promise.allSettled([failedResponse]);
        }
        assert.equal((await failedResponse).status(), 503);
        await page.locator('#orient[aria-busy="false"]').waitFor();
        assert.deepEqual(todayOffsets, [0]);
        assert.equal(failedChecks, 1);
        assert.equal(await page.locator('.task input').first().isChecked(), false);
        assert.match(await page.locator('#toast.show').innerText(), /تأكيد الحفظ غير متاح/);
      } finally {
        page.off('request', observe);
        await page.unroute(personalRoute, failCheck);
      }
      await page.locator('.task input').first().check();
      await page.locator('[data-completed="1"]').waitFor();
      await snap('today');
      await page.reload();
      await page.locator('#prompt').waitFor();
      await action('today');
      await page.locator('[data-completed="1"]').waitFor();
      assert.equal(await page.locator('.task input').first().isChecked(), true);
      await device.locator('[data-do="today"]:visible').first().click();
      await device.locator('[data-completed="1"]').waitFor();
      assert.equal(await device.locator('.task input').first().isChecked(), true);
      await device.locator('.task input').last().check();
      await device.locator('[data-completed="2"]').waitFor();
      await page.locator('.task input').last().check();
      await page.locator('[data-completed="2"]').waitFor();
      await tablet.close();
      await check();
      await action('account');
      await action('logout');
      await page.locator('#username').waitFor();
      await type('#username', 'AlphaTest');
      await type('#password', userPass);
      await tap('#auth-submit');
      await page.locator('#prompt').waitFor();
      await action('today');
      await page.getByText('تعذّر الاستئناف', { exact: true }).first().waitFor();
      await page.getByText('بانتظار الموافقة', { exact: true }).waitFor();
      await page.getByText('تمت الموافقة، بانتظار الاستئناف', { exact: true }).waitFor();
      assert.equal(await page.locator('.task-status').count(), 6);
      assert.equal(await page.locator('[data-do="next"]').count(), 0);
      await check();
      await snap('tasks');
      assert.doesNotMatch(
        await page.locator('body').innerText(),
        /قراءة كتاب|SENSITIVE|private-actor|internal-tool/
      );
      await action('history');
      await page.locator('[data-do^="open:"]').first().click();
      await page.getByText(input, { exact: true }).waitFor();
      await page.locator('[data-do="new"]:visible').first().click();
      await type('#prompt', 'ما معنى القراءة المتأنية؟');
      await tap('#send');
      await page.locator('.assistant').first().waitFor();
      assert.match(await page.locator('.assistant').first().innerText(), /النموذج المحلي/);
      await action('new');
      await action('calendar');
      await type('#prompt', 'اجتماع الفريق');
      await type('#date', '2027-05-03T13:45');
      await tap('#send');
      await page.locator('[data-do="download:0"]').waitFor();
      const download = page.waitForEvent('download');
      await action('download:0');
      const downloaded = await download;
      assert.match(downloaded.suggestedFilename(), /\.ics$/);
      assert.match(require('node:fs').readFileSync(await downloaded.path(), 'utf8'), /SUMMARY:اجتماع الفريق/);
      await action('new');
      await action('locale');
      await page.setViewportSize({ width: 320, height: 680 });
      await check();
      await snap('small');
      await page.setViewportSize({ width: 1440, height: 900 });
      await action('theme');
      await check();
      await snap('desktop');
      await page.locator('#picker').setInputFiles({
        name: 'notes.txt',
        mimeType: 'text/plain',
        buffer: Buffer.from('Fresh text here.')
      });
      await page.waitForFunction(() => document.querySelector('#prompt').value === 'Fresh text here.');
      await tap('#send');
      await page
        .getByText(/3 words/)
        .first()
        .waitFor();
      // A pending read is bound to the original session. Revoke cookies
      // before a held history request returns: no deferred Today request may
      // run once the session has reset.
      await page.locator('#orient[aria-busy="false"]').waitFor();
      let releaseHistory;
      const historyGate = new Promise(resolve => { releaseHistory = resolve; });
      const isHistory = request => request.method() === 'POST' &&
        new URL(request.url()).pathname === '/api/v1/user/chat/personal' &&
        request.postDataJSON()?.kind === 'history';
      const holdHistory = async route => {
        if (isHistory(route.request())) await historyGate;
        await route.continue();
      };
      todayOffsets.length = 0;
      page.on('request', observe);
      await page.route(personalRoute, holdHistory);
      const historyStarted = page.waitForRequest(isHistory);
      const historyResponse = page.waitForResponse(response => isHistory(response.request()));
      void historyStarted.catch(() => {});
      void historyResponse.catch(() => {});
      try {
        try {
          await action('history');
          await historyStarted;
          await action('today');
          await context.clearCookies();
        } finally {
          releaseHistory();
          await Promise.allSettled([historyResponse]);
        }
        await page.locator('#username').waitFor();
        await page.locator('#orient[aria-busy="false"]').waitFor();
        assert.deepEqual(todayOffsets, [], 'reset must discard the old session navigation');
      } finally {
        page.off('request', observe);
        await page.unroute(personalRoute, holdHistory);
      }
      assert.doesNotMatch(await page.locator('body').innerText(), /Fresh text|AlphaTest/);

      // Separate synthetic account for deferred writes. Counting the actual
      // browser POSTs distinguishes no execution from backend deduplication.
      const queueSession = await user('QueueUser');
      await type('#username', 'QueueUser');
      await type('#password', userPass);
      await tap('#auth-submit');
      await page.locator('#prompt').waitFor();
      await page.locator('#orient[aria-busy="false"]').waitFor();
      const idle = () => page.locator('#orient[aria-busy="false"]').waitFor();
      const postKind = (request, kind) => request.method() === 'POST' &&
        new URL(request.url()).pathname === personal &&
        request.postDataJSON()?.kind === kind;
      const plan = async (input, expected) => {
        await action('plan');
        await type('#prompt', input);
        await tap('#send');
        await page.getByText(expected, { exact: false }).first().waitFor();
        await idle();
      };
      // Hold an actual request. Ensure release/settlement before unroute even
      // on an assertion failure; no arbitrary delay or timeout extension.
      const during = async (pattern, predicate, begin, competing, fail = false) => {
        let release;
        const gate = new Promise(resolve => { release = resolve; });
        const handler = async route => {
          if (predicate(route.request())) {
            await gate;
            if (fail) return route.fulfill({
              status: 503, contentType: 'application/json', body: '{"code":"UNAVAILABLE"}'
            });
          }
          await route.continue();
        };
        await page.route(pattern, handler);
        const started = page.waitForRequest(predicate);
        const settled = page.waitForResponse(response => predicate(response.request()));
        void started.catch(() => {});
        void settled.catch(() => {});
        try {
          try {
            await begin();
            await started;
            await competing();
          } finally {
            release();
            await Promise.allSettled([settled]);
          }
          await idle();
        } finally {
          await page.unroute(pattern, handler);
        }
      };
      const writes = [];
      const trackWrites = request => {
        if (postKind(request, 'save-day') || postKind(request, 'check')) writes.push(request.postDataJSON());
      };
      page.on('request', trackWrites);
      try {
        await plan('queued first, queued second', '☐ queued first');
        await plan('other first, other second', '☐ other first');
        await action('plan');
        await type('#prompt', 'unsaved draft');
        await during(personalRoute, request => postKind(request, 'plan'), () => tap('#send'), async () => {
          await action('today-add:0');
          await action('today-add:1');
          await action('today-add:1');
          assert.equal(writes.length, 0, 'busy draft must not write concurrently');
        });
        const added = writes.filter(x => x.kind === 'save-day').length;
        // Recover baseline fixture only after recording the failure; this
        // lets the independent checkbox regression run on unmodified main.
        if (added === 0) { await action('today-add:1'); await idle(); }
        else assert.equal(writes[0].input, '☐ other first\n☐ other second', 'only latest queued list may be saved');
        assert.equal(added <= 1, true, 'one deferred add must never issue two POSTs');
        await action('today-add:0');
        await idle();
        await action('today');
        await idle();
        assert.equal(await page.locator('.task input').count(), 4);
        const refreshMatch = request => request.method() === 'GET' &&
          new URL(request.url()).pathname === '/user/chat/tasks';
        const firstCheck = page.locator('.task input').first();
        writes.length = 0;
        let checkboxEnabled;
        await during(tasksRoute, refreshMatch, () => action('refresh'), async () => {
          checkboxEnabled = await firstCheck.isEnabled();
          if (checkboxEnabled) {
            await page.locator('.task input').nth(1).click();
            await firstCheck.click();
          }
          assert.equal(writes.length, 0, 'busy checkbox must not write concurrently');
        });
        const checkedCount = writes.filter(x => x.kind === 'check').length;
        const checked = await firstCheck.isChecked();
        assert.equal(await page.locator('.task input').nth(1).isChecked(), false, 'superseded check must stay unchanged');
        if (checkedCount === 0) { await firstCheck.check(); await idle(); }
        assert.deepEqual(
          { added, checkboxEnabled, checkedCount, checked },
          { added: 1, checkboxEnabled: true, checkedCount: 1, checked: true },
          'both deferred writes must execute exactly once without a second click'
        );

        // Independent account session changes the same list revision while
        // the browser is busy. The deferred check must be refused pre-write,
        // not merely rejected after sending a stale mutation.
        const date = await page.locator('.daily-progress bdi').innerText();
        const current = (await (await personalReq({ kind: 'day', date }, queueSession)).json()).items;
        const firstList = current[0];
        assert.equal(firstList.entries[0].done, true);
        assert.equal(firstList.entries[1].done, false);
        const secondCheck = page.locator('.task input').nth(1);
        writes.length = 0;
        await during(tasksRoute, refreshMatch, () => action('refresh'), async () => {
          await secondCheck.click();
          const remote = await personalReq({
            kind: 'check', id: firstList.id, revision: String(firstList.revision), index: '0', checked: '0'
          }, queueSession);
          assert.equal(remote.status, 200);
        });
        assert.equal(writes.length, 0, 'changed revision must prevent the browser mutation entirely');
        assert.equal(await secondCheck.isChecked(), false);
        assert.match(await page.locator('#toast.show').innerText(), /changed|تغيّر/i);

        // Even unchanged row identities cannot authorize a check after the
        // local day changes while the operation is in flight.
        writes.length = 0;
        await during(tasksRoute, refreshMatch, () => action('refresh'), async () => {
          await secondCheck.click();
          await page.clock.setFixedTime(new Date(Date.now() + 86400000));
        });
        assert.equal(writes.length, 0, 'changed day must prevent deferred check');
        assert.match(await page.locator('#toast.show').innerText(), /changed|تغيّر/i);
        await page.clock.setFixedTime(new Date());
        await action('today');
        await idle();

        // The original request can fail with an indeterminate outcome. A
        // later checked intent must not be written automatically.
        writes.length = 0;
        await during(personalRoute, request => postKind(request, 'check'), () => firstCheck.click(), async () => {
          await secondCheck.click();
        }, true);
        assert.equal(writes.length, 1, 'no deferred check after unconfirmed first write');
        assert.equal(await secondCheck.isChecked(), false);

        // A previously saved list with the same ordered text must be
        // detected through a fresh day read, before a second save-day POST.
        await action('new');
        await idle();
        await plan('queued first, queued second', '☐ queued first');
        await action('plan');
        await type('#prompt', 'different unsaved draft');
        writes.length = 0;
        await during(personalRoute, request => postKind(request, 'plan'), () => tap('#send'), async () => {
          await action('today-add:0');
        });
        assert.equal(writes.length, 0, 'existing same list must not be submitted again');
        assert.equal(await page.locator('[data-do="today-add:0"]').count(), 0);
        assert.match(await page.locator('#toast.show').innerText(), /Already in Today|موجودة في اليوم/);

        // Defense in depth: a malformed draft response must not be mistaken
        // for an existing list just because removing its first two characters
        // happens to yield the same ordered texts. The real save-day endpoint
        // rejects each malformed input, including checked marks on creation.
        const malformed = ['XX queued first\nXX queued second', '☑ queued first\n☑ queued second'];
        const outcomes = [];
        const originalPrepare = runtime.preparePersonalDraft;
        for (const [i, input] of malformed.entries()) {
          const invalidSave = await personalReq({ kind: 'save-day', date, input }, queueSession);
          assert.equal(invalidSave.status, 400, 'server rejects malformed creation');
          const sentinel = 'malformed draft fixture ' + i;
          await action('new');
          await idle();
          runtime.preparePersonalDraft = (...args) => {
            const prepared = originalPrepare(...args);
            return args[1].input === sentinel ? input : prepared;
          };
          try {
            await plan(sentinel, input.split('\n')[0]);
          } finally {
            runtime.preparePersonalDraft = originalPrepare;
          }
          await action('plan');
          await type('#prompt', 'another unsaved draft');
          writes.length = 0;
          await during(personalRoute, request => postKind(request, 'plan'), () => tap('#send'), async () => {
            await action('today-add:0');
          });
          const toast = await page.locator('#toast.show').innerText();
          outcomes.push({
            posts: writes.length,
            offered: await page.locator('[data-do="today-add:0"]').count(),
            invalid: /Check your text or date|راجع النص أو الموعد/.test(toast)
          });
        }
        assert.deepEqual(outcomes, malformed.map(() => ({ posts: 0, offered: 1, invalid: true })),
          'malformed creation must neither mutate nor be reported as already saved');

        // If the user asked to leave a draft view while a request is busy,
        // the saved row can no longer be the visible intended target.
        await action('new');
        await idle();
        await plan('stale first, stale second', '☐ stale first');
        writes.length = 0;
        await during(personalRoute, request => postKind(request, 'history'), () => action('history'), async () => {
          await action('today-add:0');
        });
        assert.equal(writes.length, 0, 'changed view must prevent deferred save-day');
        assert.match(await page.locator('#toast.show').innerText(), /changed|تغيّر/i);

        // Queue a check and revoke the browser's session before resuming.
        await action('today');
        await idle();
        writes.length = 0;
        await during(tasksRoute, refreshMatch, () => action('refresh'), async () => {
          await firstCheck.click();
          await context.clearCookies();
        });
        await page.locator('#username').waitFor();
        assert.equal(writes.length, 0, 'reset must discard pending write before it reaches the server');
      } finally {
        page.off('request', trackWrites);
      }

      assert.ok(
        requests.every(
          (u) =>
            u.origin === origin && !u.pathname.includes('/owner/') && !u.pathname.includes('/api/v1/tasks')
        )
      );
      assert.deepEqual(errors, []);
    } finally {
      await browser.close();
    }
  }
  assert.equal((await post('/api/auth/logout', {}, a)).status, 200);
  assert.equal((await post(personal, ref, a)).status, 401);
  process.kill(process.pid, 'SIGTERM');
}
for (const [mode, enabled, chat, caps = ''] of [
  ['json', '1', '1', 'approval.durable'],
  ['sqlite', '1', '1', 'approval.durable'],
  ['json', '1', '1'],
  ['sqlite', '1', '1'],
  ['json', '0', '1'],
  ['json', '1', '0']
]) {
  test(
    'Personal UI with actual app.js ' + mode + ' ui=' + enabled + ' chat=' + chat + ' ' + caps,
    { skip: process.platform !== 'linux', timeout: 80000 },
    async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-personal-ui-'));
      const source = path.resolve(__dirname, '../..'),
        project = path.join(dir, 'project');
      try {
        fs.mkdirSync(project, { mode: 0o700 });
        for (const f of ['app.js', 'server.js', 'src', 'package.json', 'website'])
          fs.cpSync(path.join(source, f), path.join(project, f), { recursive: true });
        if (fs.existsSync(path.join(source, 'node_modules')))
          fs.symlinkSync(path.join(source, 'node_modules'), path.join(project, 'node_modules'), 'junction');
        const probe = require('node:net').createServer();
        probe.listen(0, '127.0.0.1');
        await once(probe, 'listening');
        const port = probe.address().port;
        await new Promise((r) => probe.close(r));
        execFileSync(
          process.execPath,
          ['-e', '(' + actual.toString() + ')().catch(e=>{console.error(e);process.exit(1)})'],
          {
            cwd: project,
            timeout: 69000,
            stdio: ['ignore', 'pipe', 'pipe'],
            env: {
              ...process.env,
              NODE_ENV: 'test',
              ORIENT_TEST_COMPOSITION: '1',
              ORIENT_DATA_DIR: path.join(project, '.orient-data'),
              ORIENT_ACTION_AUDIT_DIRECTORY: path.join(dir, 'audit'),
              ORIENT_OWNER_BOOTSTRAP_PASSWORD: require('node:crypto').randomBytes(30).toString('hex'),
              ORIENT_OWNER_EMAIL: 'synthetic@orient.invalid',
              ORIENT_PERSONAL_UI_ENABLED: enabled,
              ORIENT_ANSWER_ONLY_ENABLED: chat,
              ORIENT_PERSISTENCE: mode,
              ORIENT_PERSISTENCE_PROFILE: 'local',
              ORIENT_PERSISTENCE_CAPABILITIES: caps,
              ORIENT_TENANT_ID: 'local',
              ORIENT_DATABASE_URL: '',
              DATABASE_URL: '',
              ORIENT_MODEL_PROVIDER: 'none',
              ORIENT_ALLOW_UNSANDBOXED: '',
              ORIENT_BROWSER_RUNTIME_ORIGIN: '',
              HOST: '127.0.0.1',
              PORT: String(port)
            }
          }
        );
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  );
}
