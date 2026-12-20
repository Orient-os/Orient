'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const { renderPasswordPolicy } = require('../../src/core/security/password-policy');

const baseUrl = process.env.ORIENT_BASE_URL || 'http://127.0.0.1:8080';
const ownerHtml = fs.readFileSync(path.join(process.cwd(), 'website', 'owner.html'), 'utf8');
const accountHtml = fs.readFileSync(path.join(process.cwd(), 'website', 'account.html'), 'utf8');
const screenshotNames = [];

async function shot(page, outputDir, name) {
  const fileName = name + '.png';
  screenshotNames.push(fileName);
  await page.addStyleTag({ content: '.reveal, .reveal.reveal-pending { opacity: 1 !important; transform: none !important; transition: none !important; }' });
  await page.screenshot({ path: path.join(outputDir, fileName), fullPage: true });
}

test('CI captures desktop and mobile screenshots for auth, owner mode, owner page, account, and index', async t => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());

  const outputDir = path.join(process.cwd(), 'artifacts', 'website-brand', 'screenshots');
  fs.mkdirSync(outputDir, { recursive: true });
  const viewports = [
    { name: 'desktop', width: 1440, height: 900 },
    { name: 'mobile', width: 390, height: 844 }
  ];

  for (const viewport of viewports) {
    const context = await browser.newContext({
      viewport: { width: viewport.width, height: viewport.height },
      serviceWorkers: 'block'
    });
    try {
      const page = await context.newPage();

      await page.goto(baseUrl + '/auth', { waitUntil: 'domcontentloaded' });
      await page.getByRole('heading', { name: 'مرحبًا بعودتك' }).waitFor();
      await page.waitForFunction(() => [...document.querySelectorAll('img')].every(image => image.complete && image.naturalWidth > 0));
      await shot(page, outputDir, 'auth-' + viewport.name);

      await page.goto(baseUrl + '/auth?mode=owner', { waitUntil: 'domcontentloaded' });
      await page.getByRole('heading', { name: 'تحقق الإدارة' }).waitFor();
      await page.waitForFunction(() => [...document.querySelectorAll('img')].every(image => image.complete && image.naturalWidth > 0));
      assert.equal(await page.locator('.o-otp-tiles').count(), 0, 'auth owner mode must not display OTP tiles');
      await shot(page, outputDir, 'auth-owner-mode-' + viewport.name);

      await page.route('**/owner.html', route => route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        body: renderPasswordPolicy(ownerHtml)
      }));
      await page.goto(baseUrl + '/owner.html', { waitUntil: 'domcontentloaded' });
      await page.getByRole('heading', { name: 'تحقق الإدارة' }).waitFor();
      await page.waitForFunction(() => [...document.querySelectorAll('img')].every(image => image.complete && image.naturalWidth > 0));
      assert.equal(await page.locator('.o-otp-tiles').count(), 0, 'owner page must not display OTP tiles');
      await shot(page, outputDir, 'owner-' + viewport.name);

      await page.route('**/account.html', route => route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        body: renderPasswordPolicy(accountHtml)
      }));
      await page.route('**/api/auth/me', route => route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, role: 'owner', username: 'Admin', email: 'owner@example.com' })
      }));
      await page.route('**/api/owner/me', route => route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ ok: true, csrfToken: 'screenshot-fixture-token', passwordChangeRequired: true })
      }));
      await page.goto(baseUrl + '/account.html', { waitUntil: 'domcontentloaded' });
      await page.locator('#ownerNewPassword').waitFor({ state: 'visible' });
      await page.waitForFunction(() => [...document.querySelectorAll('img')].every(image => image.complete && image.naturalWidth > 0));
      assert.equal((await page.locator('#ownerVerifyTiles').innerText()).trim(), '', 'account OTP placeholders must be empty');
      await shot(page, outputDir, 'account-' + viewport.name);

      await page.unroute('**/account.html');
      await page.unroute('**/owner.html');
      await page.unroute('**/api/auth/me');
      await page.unroute('**/api/owner/me');
      await page.goto(baseUrl + '/', { waitUntil: 'domcontentloaded' });
      await page.getByRole('heading', { name: /One intent\./ }).waitFor();
      await page.waitForFunction(() => [...document.querySelectorAll('img')].every(image => image.complete && image.naturalWidth > 0));
      await shot(page, outputDir, 'index-' + viewport.name);
    } finally {
      await context.close();
    }
  }

  const staticContext = await browser.newContext({
    javaScriptEnabled: false,
    viewport: { width: 1440, height: 900 }
  });
  try {
    const staticPage = await staticContext.newPage();
    await staticPage.goto(baseUrl + '/', { waitUntil: 'load' });
    await staticPage.locator('#platform h2').waitFor();
    const platformHeading = await staticPage.locator('#platform h2').evaluate(element => {
      let opacity = 1;
      for (let node = element; node; node = node.parentElement) {
        opacity *= Number(getComputedStyle(node).opacity);
      }
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return {
        opacity,
        display: style.display,
        visibility: style.visibility,
        width: rect.width,
        height: rect.height,
        text: element.textContent
      };
    });
    assert.equal(platformHeading.opacity, 1, 'platform heading must be statically visible with JavaScript disabled');
    assert.notEqual(platformHeading.display, 'none');
    assert.notEqual(platformHeading.visibility, 'hidden');
    assert.ok(platformHeading.width > 0 && platformHeading.height > 0);
    assert.match(platformHeading.text, /One intent\./);
  } finally {
    await staticContext.close();
  }

  for (const fileName of screenshotNames) {
    const filePath = path.join(outputDir, fileName);
    assert.ok(fs.existsSync(filePath), fileName + ' must be generated');
    assert.ok(fs.statSync(filePath).size > 1000, fileName + ' must contain rendered pixels');
  }
});
