'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

async function verifyWorkbenchAudit(t, ownerContext, baseUrl) {
  await t.test('Workbench shows a persisted project audit observation after completion and reload', async t => {
    const page = await ownerContext.newPage();
    t.after(() => page.close());
    await page.goto(baseUrl + '/workbench');
    await page.locator('#connectionDot.ok').waitFor({ state: 'attached' });
    await page.getByRole('button', { name: 'فحص المشروع', exact: true }).click();
    const [response] = await Promise.all([
      page.waitForResponse(result => new URL(result.url()).pathname === '/api/v1/tasks'
        && result.request().method() === 'POST'),
      page.locator('#submitTask').click()
    ]);
    assert.equal(response.status(), 201);
    const { task } = await response.json();
    assert.equal(task.status, 'completed');
    async function checkLabelDirections() {
      const names = page.locator('#projectAuditSummary .detail-cell small');
      await names.last().waitFor({ state: 'attached' });
      assert.deepEqual(await names.allTextContents(), [
        'src/', 'test/', 'AGENT.md', '.git', 'ملف تعريف المشروع المدعوم'
      ]);
      const isolated = await names.locator('bdi').evaluateAll(elements => elements.map(element => ({
        text: element.textContent,
        direction: getComputedStyle(element).direction,
        unicodeBidi: getComputedStyle(element).unicodeBidi
      })));
      assert.deepEqual(isolated, ['src/', 'test/', 'AGENT.md', '.git'].map(text => ({
        text, direction: 'ltr', unicodeBidi: 'isolate'
      })), 'Latin audit labels must retain their punctuation order');
      assert.equal(await names.last().evaluate(element => getComputedStyle(element).direction), 'rtl');
    }
    async function checkDetails() {
      await page.waitForFunction(id => document.querySelector('#taskDetails .task-id')?.textContent === id, task.id);
      const summary = page.locator('#projectAuditSummary');
      assert.equal(await summary.count(), 1, 'the completed audit must have a visible, bounded result');
      await summary.scrollIntoViewIfNeeded();
      await summary.waitFor({ state: 'visible' });
      const bounds = await summary.evaluate(element => {
        const rect = element.getBoundingClientRect();
        return { width: rect.width, height: rect.height,
          inViewport: rect.bottom > 0 && rect.top < innerHeight && rect.right > 0 && rect.left < innerWidth };
      });
      assert.ok(bounds.width > 0 && bounds.height > 0 && bounds.inViewport, 'audit panel must have rendered area in viewport');
      await summary.getByRole('heading', { name: 'ملخص فحص المشروع (قراءة فقط)' }).waitFor({ state: 'visible' });
      const values = summary.locator('.detail-cell strong');
      assert.equal(await values.count(), 5);
      for (const value of await values.all()) await value.waitFor({ state: 'visible' });
      const text = await summary.textContent();
      assert.match(text, /test\/.*تم رصده/);
      assert.match(text, /لم تُشغّل الاختبارات أو البناء/);
      assert.doesNotMatch(text, /projectRoot|agentInstructions|safe-to-proceed|score/);
    }
    await t.test('Workbench preserves Latin audit label order in RTL', checkLabelDirections);
    await checkDetails();
    const screenshot = path.join(process.cwd(), 'artifacts', 'website-brand', 'workbench-project-audit-summary.png');
    fs.mkdirSync(path.dirname(screenshot), { recursive: true });
    await page.locator('#projectAuditSummary').screenshot({ path: screenshot });
    assert.ok(fs.statSync(screenshot).size > 1000, 'audit panel screenshot must contain rendered pixels');
    await page.reload();
    await page.locator('#taskList .task').filter({ hasText: task.id }).click();
    await checkLabelDirections();
    await checkDetails();
    await page.route('**/api/v1/tasks/' + task.id, async route => {
      const response = await route.fetch();
      const body = await response.json();
      delete body.task.projectAuditSummary;
      await route.fulfill({ response, json: body });
    });
    await page.locator('#refreshSelected').click();
    const unavailable = page.getByText('تعذّر عرض ملخص الفحص لهذه المهمة.', { exact: true });
    await unavailable.waitFor({ state: 'attached' });
    assert.equal(await unavailable.textContent(), 'تعذّر عرض ملخص الفحص لهذه المهمة.');
    assert.equal(await page.locator('#projectAuditSummary').count(), 0);
  });

  await t.test('Workbench does not mention audit results for a completed non-audit task', async t => {
    const page = await ownerContext.newPage();
    t.after(() => page.close());
    await page.goto(baseUrl + '/workbench');
    await page.locator('#connectionDot.ok').waitFor({ state: 'attached' });
    await page.getByRole('button', { name: 'تحليل واقتراح تغيير', exact: true }).click();
    const [response] = await Promise.all([
      page.waitForResponse(result => new URL(result.url()).pathname === '/api/v1/tasks'
        && result.request().method() === 'POST'),
      page.locator('#submitTask').click()
    ]);
    assert.equal(response.status(), 201);
    const { task } = await response.json();
    assert.equal(task.status, 'completed');
    await page.waitForFunction(id => document.querySelector('#taskDetails .task-id')?.textContent === id, task.id);
    assert.equal(await page.locator('#projectAuditSummary').count(), 0);
    assert.doesNotMatch(await page.locator('#taskDetails').textContent(), /تعذّر عرض ملخص الفحص|نتيجة فحص معتمدة متاحة/);
  });
}

module.exports = verifyWorkbenchAudit;
