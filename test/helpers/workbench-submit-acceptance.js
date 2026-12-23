'use strict';

const assert = require('node:assert/strict');

async function verifyWorkbenchSubmission(t, ownerContext, baseUrl) {
  await t.test('Workbench displays a real unsupported-goal response as a confirmed rejection', async t => {
    const page = await ownerContext.newPage();
    t.after(() => page.close());
    const pendingStorageKey = 'orient.workbench.pending-task.v1';
    const goal = 'Prepare a plan for my next workday';
    await page.goto(baseUrl + '/workbench');
    await page.locator('#connectionDot.ok').waitFor({ state: 'attached' });
    await page.locator('#goal').fill(goal);
    const [response] = await Promise.all([
      page.waitForResponse(result => new URL(result.url()).pathname === '/api/v1/tasks'
        && result.request().method() === 'POST'),
      page.locator('#submitTask').click()
    ]);
    assert.equal(response.status(), 422);
    const body = await response.json();
    assert.equal(body.code, 'TASK_GOAL_UNSUPPORTED');
    assert.equal(typeof body.message, 'string');
    await page.locator('#submitMessage.error').waitFor();
    await page.waitForFunction(() => !document.querySelector('#submitTask').disabled);
    const message = await page.locator('#submitMessage').textContent();
    assert.equal(message, 'تم رفض المهمة: ' + body.message);
    assert.doesNotMatch(message, /لم يمكن تأكيد|غير محسوم|أعد المحاولة/);
    assert.equal(await page.locator('#goal').inputValue(), goal, 'the goal remains editable');
    assert.equal(await page.locator('#connectionDot.ok').count(), 1, 'the server responded');
    assert.equal(await page.evaluate(key => sessionStorage.getItem(key), pendingStorageKey), null);
    await page.reload();
    await page.locator('#connectionDot.ok').waitFor({ state: 'attached' });
    assert.doesNotMatch(await page.locator('#submitMessage').textContent(), /استُعيد طلب إرسال غير محسوم/);
  });

  for (const [kind, responseFixture] of [
    ['network failure', null],
    ['server failure', { status: 503, json: { code: 'TASK_EXECUTION_RECONCILIATION_REQUIRED', message: 'fixture server failure' } }],
    ['409 conflict', { status: 409, json: { code: 'TASK_EXECUTION_IN_PROGRESS', message: 'fixture conflict' } }],
    ['other 422', { status: 422, json: { code: 'VALIDATION_ERROR', message: 'fixture validation' } }]
  ]) {
    await t.test('Workbench retains the same pending key across reload after ' + kind, async t => {
      const page = await ownerContext.newPage();
      t.after(() => page.close());
      const pendingStorageKey = 'orient.workbench.pending-task.v1';
      const goal = 'test ambiguous task submission';
      const keys = [];
      await page.route('**/api/v1/tasks', async route => {
        const request = route.request();
        if (request.method() !== 'POST') return route.continue();
        const key = request.headers()['idempotency-key'];
        assert.ok(key);
        assert.equal(request.postDataJSON().idempotencyKey, key);
        keys.push(key);
        if (responseFixture) await route.fulfill(responseFixture);
        else await route.abort('failed');
      });
      await page.goto(baseUrl + '/workbench');
      await page.locator('#connectionDot.ok').waitFor({ state: 'attached' });
      await page.locator('#goal').fill(goal);
      await page.locator('#submitTask').click();
      await page.locator('#submitMessage.error').waitFor();
      const message = await page.locator('#submitMessage').textContent();
      assert.match(message, /لم يمكن تأكيد نتيجة الإرسال/);
      assert.doesNotMatch(message, /تم رفض المهمة/);
      assert.equal(keys.length, 1);
      assert.deepEqual(await page.evaluate(key => JSON.parse(sessionStorage.getItem(key)), pendingStorageKey),
        { key: keys[0], goal });
      await page.reload();
      await page.getByText(/استُعيد طلب إرسال غير محسوم/).waitFor();
      assert.equal(await page.locator('#goal').inputValue(), goal);
      await page.locator('#submitTask').click();
      await page.locator('#submitMessage.error').waitFor();
      assert.deepEqual(keys, [keys[0], keys[0]], 'manual retry must reuse the original key');
    });
  }
}

module.exports = verifyWorkbenchSubmission;
