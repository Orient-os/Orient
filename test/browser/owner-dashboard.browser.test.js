'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');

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
  await ownerPage.getByLabel('البريد الإلكتروني أو اسم المستخدم').fill(['elsaadani40','gmail.com'].join('@'));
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

  await ownerPage.getByRole('heading', { name: 'لوحة تحكم المالك' }).waitFor();
  await ownerPage.getByRole('heading', { name: 'اتصال محرك ORIENT' }).waitFor();

  const approvalRequestOrder = [];
  let blockedCancellationCount = 0;
  await ownerPage.route('**/owner/approvals?limit=50', async route => {
    if (route.request().method() !== 'GET') return route.continue();
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        approvals: [{
          approvalId: 'approval-browser-recovery',
          executionId: 'execution-browser-recovery',
          tool: 'project.execute_change',
          capability: 'workspace.write',
          step: 1,
          expiresAt: new Date(Date.now() + 60000).toISOString(),
          summary: {
            kind: 'file_change',
            changeCount: 1,
            changes: [{
              action: 'create',
              path: 'src/recovery.txt',
              contentBytes: 12,
              proposedContent: 'approved data',
              proposedContentSha256: 'a'.repeat(64),
              contentHashValid: true,
              contentTruncated: false
            }]
          }
        }, ...(!blockedCancellationCount ? [{
          executionId: 'execution-blocked-recovery',
          tool: 'danger.write',
          capability: 'recovery',
          recoveryBlocked: true,
          recoveryReason: 'APPROVAL_STORE_READ_FAILED',
          summary: null
        }] : [])]
      })
    });
  });
  await ownerPage.route('**/owner/executions/execution-blocked-recovery/cancel', async route => {
    blockedCancellationCount += 1;
    assert.equal(route.request().method(), 'POST');
    assert.deepEqual(route.request().postDataJSON(), { reason: 'owner_rejected' });
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'running', cancellationRequested: true }) });
  });
  await ownerPage.route('**/owner/approvals/approval-browser-recovery/decision', async route => {
    approvalRequestOrder.push('decision');
    assert.equal(route.request().method(), 'POST');
    assert.deepEqual(route.request().postDataJSON(), {
      executionId: 'execution-browser-recovery',
      decision: 'approved'
    });
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) });
  });
  await ownerPage.route('**/owner/executions/execution-browser-recovery/resume', async route => {
    approvalRequestOrder.push('resume');
    assert.equal(route.request().method(), 'POST');
    assert.deepEqual(route.request().postDataJSON(), {
      approval: { approvalId: 'approval-browser-recovery' }
    });
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'completed', resumed: true }) });
  });
  ownerPage.on('dialog', dialog => dialog.accept());

  const ownerDashboardResponse = await ownerPage.goto(baseUrl + '/owner');
  assert.match(ownerDashboardResponse.headers()['content-security-policy'] || '', /img-src 'self'/);
  const ownerLogo = ownerPage.locator('.brand-logo');
  await ownerLogo.waitFor({ state: 'visible' });
  await ownerPage.waitForFunction(() => {
    const image = document.querySelector('.brand-logo');
    return image && image.complete && image.naturalWidth > 0;
  });
  assert.ok(await ownerLogo.evaluate(image => image.naturalWidth > 0), 'the owner dashboard logo must load in Chromium');
  const approvedCard = ownerPage.locator('#approval-items article').filter({ hasText: 'execution-browser-recovery' });
  await approvedCard.getByRole('button', { name: 'موافقة واستئناف' }).click();
  await ownerPage.waitForFunction(() => {
    const status = document.getElementById('approval-status');
    return status && !status.textContent.includes('جارٍ إرسال الموافقة');
  }, null, { timeout: 10000 });
  assert.deepEqual(approvalRequestOrder, ['decision', 'resume'], 'the owner UI must persist the approval decision before dispatching resume');

  const blockedCard = ownerPage.locator('#approval-items article').filter({ hasText: 'execution-blocked-recovery' });
  await blockedCard.waitFor({ state: 'visible' });
  assert.equal(await blockedCard.getByRole('button', { name: 'موافقة واستئناف' }).isDisabled(), true);
  await blockedCard.getByRole('button', { name: 'رفض وإلغاء التنفيذ' }).click();
  await ownerPage.waitForFunction(() => document.getElementById('approval-status')?.textContent.includes('تم إرسال طلب الإلغاء'));
  assert.equal(blockedCancellationCount, 1, 'blocked recovery entries must remain cancel-only and use the existing owner cancellation route');

  await ownerPage.screenshot({ path: path.join(process.cwd(), 'artifacts', 'website-brand', 'owner-dashboard-mobile.png'), fullPage: true });
  await ownerPage.goto(baseUrl + '/dashboard.html');
  await ownerPage.getByRole('button', { name: 'فحص الاتصال' }).waitFor();
  await ownerPage.waitForFunction(() => {
    const status = document.querySelector('#runtime-status');
    return status && (status.textContent.includes('متصل') || status.textContent.includes('تعذر التحقق من Runtime'));
  }, null, { timeout: 15000 });
  assert.match(await ownerPage.locator('#runtime-status').innerText(), /متصل/);
  assert.match(await ownerPage.locator('#runtime-detail').innerText(), /إجمالي المهام المسجل فعليًا: 0/);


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
