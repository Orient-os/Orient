'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const verifyWorkbenchSubmission = require('../helpers/workbench-submit-acceptance');
const verifyWorkbenchAudit = require('../helpers/workbench-audit-acceptance');

const baseUrl = process.env.ORIENT_BASE_URL || 'http://127.0.0.1:8080';
const bootstrapPassword = process.env.ORIENT_OWNER_BOOTSTRAP_PASSWORD;
const dataDir = process.env.ORIENT_DATA_DIR;
const rotatedPassword = require('node:crypto').randomBytes(24).toString('base64url') + '!A1';

test('real Chromium owner first-run flow, dashboard runtime failure state, and public-user isolation', async t => {
  assert.ok(bootstrapPassword, 'ORIENT_OWNER_BOOTSTRAP_PASSWORD must be supplied by the isolated CI job');
  assert.ok(dataDir, 'ORIENT_DATA_DIR must point to an isolated temporary directory');

  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());

  fs.mkdirSync(path.join(process.cwd(), 'artifacts', 'website-brand'), { recursive: true });

  const ownerContext = await browser.newContext({ serviceWorkers: 'block' });
  t.after(() => ownerContext.close());
  const ownerPage = await ownerContext.newPage();

  await ownerPage.goto(baseUrl + '/auth');
  await ownerPage.waitForFunction(() => { const image = document.querySelector('.brand-logo'); return image && image.complete && image.naturalWidth > 0; });
  assert.ok(await ownerPage.locator('.brand-logo').evaluate(image => image.naturalWidth > 0), 'auth page brand logo must load');
  await ownerPage.getByLabel('البريد الإلكتروني أو اسم المستخدم').fill(process.env.ORIENT_OWNER_EMAIL || 'owner@example.com');
  await ownerPage.getByLabel('كلمة المرور', { exact: true }).fill(bootstrapPassword);
  await ownerPage.locator('#submit').click();
  await ownerPage.waitForURL('**/account.html');
  await ownerPage.waitForFunction(() => { const image = document.querySelector('.brand-logo'); return image && image.complete && image.naturalWidth > 0; });
  assert.ok(await ownerPage.locator('.brand-logo').evaluate(image => image.naturalWidth > 0), 'account page brand logo must load');

  await ownerPage.locator('#ownerNewPassword').fill(rotatedPassword);
  await ownerPage.locator('#ownerConfirmPassword').fill(rotatedPassword);
  await ownerPage.getByRole('button', { name: 'حفظ كلمة المرور والمتابعة' }).click();
  await ownerPage.locator('#advancedDashboard').waitFor({ state: 'visible' });
  await ownerPage.locator('#advancedDashboard').click();
  await ownerPage.waitForURL('**/dashboard.html');

  await ownerPage.getByRole('heading', { name: 'لوحة تحكم الإدارة' }).waitFor();
  await ownerPage.getByRole('heading', { name: 'اتصال محرك ORIENT' }).waitFor();

  const approvalRequestOrder = [];
  let rejectDecision = true;
  await ownerPage.route('**/owner/approvals?*', route => route.fulfill({ json: { approvals: [{
    approvalId: 'approval-browser-recovery',
    executionId: 'execution-browser-recovery',
    tool: 'project.execute_change',
    summary: { kind: 'file_change', changeCount: 1, changes: [{
      action: 'create', path: 'approved.txt', proposedContent: 'approved',
      contentBytes: 8, proposedContentSha256: 'a'.repeat(64), contentHashValid: true
    }] }
  }] } }));
  await ownerPage.route('**/owner/approvals/approval-browser-recovery/decision', async route => {
    approvalRequestOrder.push('decision');
    assert.deepEqual(route.request().postDataJSON(), {
      executionId: 'execution-browser-recovery', decision: 'approved'
    });
    await route.fulfill(rejectDecision
      ? { status: 409, json: { message: 'Decision rejected for test' } }
      : { status: 409, json: { code: 'APPROVAL_DECISION_CONFLICT' } });
  });
  await ownerPage.route('**/owner/approvals/approval-browser-recovery/decision?*', async route => {
    approvalRequestOrder.push('read');
    assert.equal(route.request().method(), 'GET');
    assert.equal(new URL(route.request().url()).searchParams.get('executionId'), 'execution-browser-recovery');
    await route.fulfill({ json: { decision: 'approved' } });
  });
  await ownerPage.route('**/owner/executions/execution-browser-recovery/resume', async route => {
    approvalRequestOrder.push('resume');
    assert.deepEqual(route.request().postDataJSON(), { approval: { approvalId: 'approval-browser-recovery' } });
    await route.fulfill({ json: { status: 'completed' } });
  });
  ownerPage.once('dialog', dialog => dialog.accept());

  const ownerDashboardResponse = await ownerPage.goto(baseUrl + '/owner');
  const approve = ownerPage.locator('#approval-items').getByRole('button', { name: 'موافقة واستئناف' });
  await approve.click();
  await ownerPage.getByText('Decision rejected for test', { exact: true }).waitFor();
  assert.deepEqual(approvalRequestOrder, ['decision']);
  rejectDecision = false;
  ownerPage.once('dialog', dialog => dialog.accept());
  await Promise.all([
    ownerPage.waitForResponse(response => response.url().endsWith('/execution-browser-recovery/resume')),
    approve.click()
  ]);
  assert.deepEqual(approvalRequestOrder, ['decision', 'decision', 'read', 'resume']);

  assert.match(ownerDashboardResponse.headers()['content-security-policy'] || '', /img-src 'self'/);
  await ownerPage.getByRole('heading', { name: 'سجل أفعال الوكيل' }).waitFor();
  await ownerPage.waitForFunction(() => {
    const status = document.querySelector('#action-audit-status');
    return status && (status.textContent === 'لا توجد أفعال مسجلة بعد.' ||
      document.querySelector('#action-audit-rows tr'));
  });
  const auditExport = await ownerContext.request.get(baseUrl + '/owner/action-audit/export');
  assert.ok([200, 503].includes(auditExport.status()));
  const ownerLogo = ownerPage.locator('.brand-logo');
  await ownerLogo.waitFor({ state: 'visible' });
  await ownerPage.waitForFunction(() => {
    const image = document.querySelector('.brand-logo');
    return image && image.complete && image.naturalWidth > 0;
  });
  assert.ok(await ownerLogo.evaluate(image => image.naturalWidth > 0), 'the owner dashboard logo must load in Chromium');
  await ownerPage.screenshot({ path: path.join(process.cwd(), 'artifacts', 'website-brand', 'owner-dashboard-mobile.png'), fullPage: true });
  const providerCard = ownerPage.locator('#provider-card');
  await providerCard.getByRole('heading', { name: 'المزودات الخارجية' }).waitFor({ timeout: 5000 });
  const provider = providerCard.locator('article').filter({ has: ownerPage.getByRole('heading', { name: 'openai', exact: true }) });
  const key = provider.getByLabel('مفتاح API');
  assert.equal(await key.getAttribute('type'), 'password');
  const fixtureCredential = require('node:crypto').randomBytes(18).toString('base64url');
  await key.fill(fixtureCredential);

  async function updateProvider(action, method, label) {
    const [response] = await Promise.all([
      ownerPage.waitForResponse(result =>
        new URL(result.url()).pathname === '/owner/providers/openai/' + action &&
        result.request().method() === method),
      provider.getByRole('button', { name: label, exact: true }).click()
    ]);
    assert.equal(response.status(), 200);
    assert.equal((await response.text()).includes(fixtureCredential), false);
  }

  await updateProvider('key', 'PUT', 'حفظ المفتاح');
  await provider.getByText(/المفتاح: موجود/).waitFor();
  assert.equal(await key.inputValue(), '');
  await updateProvider('consent', 'PUT', 'منح الموافقة');
  await provider.getByText(/الموافقة: ممنوحة/).waitFor();
  await updateProvider('consent', 'DELETE', 'سحب الموافقة');
  await provider.getByText(/الموافقة: غير ممنوحة/).waitFor();
  await updateProvider('key', 'DELETE', 'مسح المفتاح');
  await provider.getByText(/المفتاح: المفتاح ناقص/).waitFor();

  await ownerPage.goto(baseUrl + '/dashboard.html');
  await ownerPage.getByRole('button', { name: 'فحص الاتصال' }).waitFor();
  await ownerPage.waitForFunction(() => {
    const status = document.querySelector('#runtime-status');
    return status && (status.textContent.includes('متصل') || status.textContent.includes('تعذر التحقق من Runtime'));
  }, null, { timeout: 15000 });
  assert.match(await ownerPage.locator('#runtime-status').innerText(), /متصل/);
  assert.match(await ownerPage.locator('#runtime-detail').innerText(), /إجمالي المهام المسجل فعليًا: 0/);


  await verifyWorkbenchSubmission(t, ownerContext, baseUrl);
  await verifyWorkbenchAudit(t, ownerContext, baseUrl);

  // Exercise the real owner chat UI with deterministic API fixtures. The
  // final answer contains HTML-looking text and must remain plain text in the DOM.
  let chatPostIntercepted = false;
  let answerIntercepted = false;
  let streamIntercepted = false;
  await ownerPage.route('**/*', async route => {
    const request = route.request();
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/owner/chat') {
      chatPostIntercepted = true;
      await route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify({ apiVersion: 'v1', task: { id: 'browser-final-answer', status: 'running' }, replayed: false })
      });
      return;
    }
    if (request.method() === 'GET' && new URL(request.url()).pathname === '/owner/chat/browser-final-answer/stream') {
      streamIntercepted = true;
      await route.fulfill({
        status: 200,
        contentType: 'text/event-stream; charset=utf-8',
        headers: { 'Cache-Control': 'no-cache' },
        body: 'event: final\ndata: ' + JSON.stringify({ text: 'نص آمن <img src=x data-test=literal>' }) + '\n\n'
      });
      return;
    }
    if (request.method() === 'GET' && new URL(request.url()).pathname === '/owner/chat/browser-final-answer/response') {
      answerIntercepted = true;
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          apiVersion: 'v1',
          assistant: { text: 'نص آمن <img src=x data-test=literal>', status: 'available' },
          task: { id: 'browser-final-answer', status: 'completed' },
          evidenceReferences: [],
          approvalRequired: false
        })
      });
      return;
    }
    await route.continue();
  });
  await ownerPage.route('**/api/v1/tasks/**', async route => {
    const pathname = new URL(route.request().url()).pathname;
    if (!pathname.startsWith('/api/v1/tasks/browser-final-answer')) return route.continue();
    if (pathname.endsWith('/events')) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ apiVersion: 'v1', items: [], page: { limit: 50, nextCursor: null, hasMore: false, gapDetected: false } })
      });
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ apiVersion: 'v1', task: { id: 'browser-final-answer', status: 'completed' } })
    });
  });

  await ownerPage.goto(baseUrl + '/chat');
  await ownerPage.getByText('جلسة المالك مؤكدة', { exact: false }).waitFor({ timeout: 10000 });
  await ownerPage.getByLabel('رسالتك إلى ORIENT').fill('اختبار عرض الإجابة النهائية');
  await ownerPage.getByRole('button', { name: 'إرسال المهمة' }).click();
  assert.equal(chatPostIntercepted, true, 'owner chat POST fixture must intercept the submitted request');
  await ownerPage.waitForTimeout(250);
  assert.equal(answerIntercepted, true, 'owner response-metadata fixture must intercept the response poll');
  assert.equal(streamIntercepted, true, 'owner SSE fixture must intercept the final answer stream');
  const finalAnswer = ownerPage.locator('.final-answer .content');
  await finalAnswer.waitFor({ timeout: 10000 });
  assert.equal(await finalAnswer.textContent(), 'نص آمن <img src=x data-test=literal>');
  assert.equal(await ownerPage.locator('.final-answer img').count(), 0);
  assert.equal(await ownerPage.locator('.final-answer').getAttribute('aria-label'), 'إجابة ORIENT النهائية');

  // Return to the dashboard because the chat page has no dashboard logout control.
  await ownerPage.goto(baseUrl + '/account.html');
  await ownerPage.getByRole('button', { name: 'تسجيل الخروج' }).waitFor({ timeout: 10000 });

  const ownerState = JSON.parse(fs.readFileSync(dataDir + '/owner.json', 'utf8'));
  assert.equal(ownerState.mustChangePassword, false);
  assert.equal(typeof ownerState.passwordHash, 'string');
  assert.match(ownerState.passwordHash, /^[a-f0-9]{128}:[a-f0-9]{32}$/);
  assert.equal(Object.hasOwn(ownerState, 'password'), false);
  assert.ok(Array.isArray(ownerState.sessions));
  assert.equal(JSON.stringify(ownerState).includes(bootstrapPassword), false);

  await ownerPage.getByRole('button', { name: 'تسجيل الخروج' }).click();
  await ownerPage.waitForURL('**/');

  const publicContext = await browser.newContext();
  t.after(() => publicContext.close());
  const publicPage = await publicContext.newPage();
  await publicPage.goto(baseUrl + '/auth');
  await publicPage.getByRole('button', { name: 'إنشاء حساب' }).click();
  await publicPage.getByLabel('اسم المستخدم').fill('BrowserPublicUser');
  await publicPage.getByLabel('كلمة المرور', { exact: true }).fill('public-browser-password-2026!');
  await publicPage.getByLabel('تأكيد كلمة المرور').fill('public-browser-password-2026!');
  await publicPage.getByRole('button', { name: 'إنشاء الحساب' }).click();
  await publicPage.waitForURL('**/account.html');

  await publicPage.goto(baseUrl + '/dashboard.html');
  await publicPage.waitForURL('**/auth');
  assert.equal(new URL(publicPage.url()).pathname, '/auth');
});
