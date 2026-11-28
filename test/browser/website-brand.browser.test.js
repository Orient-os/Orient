'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');

const baseUrl = process.env.ORIENT_BASE_URL || 'http://127.0.0.1:8080';

test('mobile website header and footer render the ORIENT logo in English and Arabic', async t => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());

  const page = await browser.newPage({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 1
  });
  t.after(() => page.close());

  const outputDir = path.join(process.cwd(), 'artifacts', 'website-brand');
  fs.mkdirSync(outputDir, { recursive: true });

  await page.goto(baseUrl + '/', { waitUntil: 'domcontentloaded' });
  const headerLogo = page.locator('header.topbar .brand-mark');
  const footerLogo = page.locator('footer .brand-mark');
  await headerLogo.waitFor({ state: 'visible' });
  await page.waitForFunction(() => [...document.querySelectorAll('.brand-mark')].every(image => image.complete && image.naturalWidth > 0));
  assert.equal(await headerLogo.evaluate(image => image.naturalWidth > 0), true);
  assert.equal(await footerLogo.evaluate(image => image.naturalWidth > 0), true);
  assert.equal(await page.locator('html').getAttribute('dir'), 'ltr');

  await page.locator('header.topbar').screenshot({ path: path.join(outputDir, 'header-en-mobile.png') });
  await footerLogo.scrollIntoViewIfNeeded();
  await page.locator('footer.footer').screenshot({ path: path.join(outputDir, 'footer-en-mobile.png') });

  await page.locator('#lang').click();
  await page.waitForFunction(() => document.documentElement.lang === 'ar' && document.documentElement.dir === 'rtl');
  await page.locator('header.topbar').screenshot({ path: path.join(outputDir, 'header-ar-mobile.png') });
  await footerLogo.scrollIntoViewIfNeeded();
  await page.locator('footer.footer').screenshot({ path: path.join(outputDir, 'footer-ar-mobile.png') });
});
