'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');
const { chromium } = require('playwright');
const { build } = require('../../website-public/build.cjs');

const pages = ['', 'about/', 'install/', 'contact/', 'reports/', 'privacy/', 'terms/'];
const routes = [...pages, ...pages.map(route => 'ar/' + route)];
const canonicalBase = new URL(process.env.ORIENT_SITE_URL || 'https://orient-os.is-a.dev/');
if (!canonicalBase.pathname.endsWith('/')) canonicalBase.pathname += '/';
const canonicalRoot = canonicalBase.href;
const prefix = '/Orient/';
const types = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2'
};
let temp;
let artifact;
let server;
let base;
let browser;

before(async () => {
  if (process.env.PAGES_ARTIFACT) {
    artifact = path.resolve(process.env.PAGES_ARTIFACT);
  } else {
    temp = await fs.mkdtemp(path.join(os.tmpdir(), 'orient-pages-'));
    artifact = path.join(temp, 'artifact');
    build(artifact);
  }
  const entries = await fs.readdir(artifact, { recursive: true, withFileTypes: true });
  const resources = new Map();
  for (const entry of entries.filter(item => item.isFile())) {
    const filename = path.join(entry.parentPath, entry.name);
    const address = prefix + path.relative(artifact, filename).split(path.sep).join('/');
    const mediaType = types[path.extname(filename)] || 'application/octet-stream';
    const response = { body: await fs.readFile(filename), mediaType };
    resources.set(address, response);
    if (entry.name === 'index.html') resources.set(address.slice(0, -entry.name.length), response);
  }
  server = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    const resource = resources.get(pathname);
    if (!resource) {
      const notFound = resources.get(prefix + '404.html');
      res.writeHead(404, { 'Content-Type': notFound.mediaType }).end(notFound.body);
      return;
    }
    res.writeHead(200, { 'Content-Type': resource.mediaType }).end(resource.body);
  });
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
  base = `http://127.0.0.1:${server.address().port}${prefix}`;
  browser = await chromium.launch(process.env.PUBLIC_TEST_CHROMIUM
    ? { executablePath: process.env.PUBLIC_TEST_CHROMIUM }
    : {});
});

after(async () => {
  await browser?.close();
  if (server?.listening) await new Promise(resolve => server.close(resolve));
  if (temp) await fs.rm(temp, { recursive: true, force: true });
});

test('Pages artifact exposes only the fourteen public documents, 404 and public assets', async () => {
  const files = (await fs.readdir(artifact, { recursive: true, withFileTypes: true }))
    .filter(entry => entry.isFile())
    .map(entry => path.relative(artifact, path.join(entry.parentPath, entry.name)));
  assert.deepEqual(files.filter(file => file.endsWith('.html')).sort(), ['404.html', ...routes.map(route => route + 'index.html')].sort());
  assert.ok(files.includes('.nojekyll'));
  assert.ok(files.every(file => file === '.nojekyll' || file.endsWith('/index.html') ||
    file === 'index.html' || file === '404.html' || /^assets\/[\w-]+\.(?:css|png|svg|woff2|txt)$/.test(file)));
  for (const route of ['auth', 'account', 'dashboard', 'owner']) {
    for (const variant of [route, route + '/', route + '.html']) {
      assert.equal((await fetch(base + variant)).status, 404, variant);
    }
  }
});

test('public documents render without JavaScript and all local links resolve under /Orient/', async () => {
  const context = await browser.newContext({ javaScriptEnabled: false });
  const tab = await context.newPage();
  const external = new Set();
  const checked = new Map();
  try {
    for (const route of routes) {
      const address = base + route;
      assert.equal((await tab.goto(address)).status(), 200);
      const heading = tab.getByRole('heading', { level: 1 });
      assert.equal(await heading.count(), 1);
      assert.ok(await heading.isVisible(), route);
      assert.ok((await tab.locator('main').innerText()).length > 100, route);
      assert.equal(await tab.locator('script, form').count(), 0, route);
      const canonical = await tab.locator('link[rel="canonical"]').getAttribute('href');
      assert.equal(canonical, canonicalRoot + route);
      assert.equal(await tab.locator('meta[property="og:url"]').getAttribute('content'), canonical);
      const image = await tab.locator('meta[property="og:image"]').getAttribute('content');
      assert.equal(image, canonicalRoot + 'assets/social.png');
      assert.equal((await fetch(base + image.slice(canonicalRoot.length))).headers.get('content-type'), 'image/png');
      const englishRoute = route.startsWith('ar/') ? route.slice(3) : route;
      const alternates = { en: englishRoute, ar: 'ar/' + englishRoute, 'x-default': englishRoute };
      for (const [language, alternate] of Object.entries(alternates)) {
        assert.equal(await tab.locator(`link[rel="alternate"][hreflang="${language}"]`).getAttribute('href'), canonicalRoot + alternate);
      }
      for (const element of await tab.locator('a[href], link[rel="stylesheet"], link[rel="icon"], img[src]').all()) {
        const href = await element.getAttribute('href') ?? await element.getAttribute('src');
        const url = new URL(href, address);
        if (url.origin !== new URL(base).origin) {
          assert.equal(url.protocol, 'https:', href);
          external.add(url.href);
          continue;
        }
        assert.ok(!href.startsWith('/') && url.pathname.startsWith(prefix), href);
        const hash = url.hash;
        url.hash = '';
        if (!checked.has(url.href)) {
          const response = await fetch(url);
          assert.equal(response.status, 200, url.href);
          checked.set(url.href, await response.text());
        }
        if (hash) assert.ok(checked.get(url.href).includes(`id="${hash.slice(1)}"`), href);
      }
    }
    await tab.goto(base);
    await tab.getByRole('link', { name: 'How to try it' }).click();
    assert.equal(tab.url(), base + 'install/');
    await tab.getByRole('link', { name: 'العربية' }).click();
    assert.equal(tab.url(), base + 'ar/install/');
    const installCopy = await tab.locator('main').innerText();
    assert.match(installCopy, /Node\.js 22/);
    assert.match(installCopy, /15 حرفًا/);
    assert.doesNotMatch(installCopy, /10 أرقام/);
    assert.match(await tab.locator('pre').innerText(), /npm start/);
    for (const reportingPage of ['reports/', 'contact/', 'ar/reports/', 'ar/contact/']) {
      await tab.goto(base + reportingPage);
      const copy = await tab.locator('main').innerText();
      assert.match(copy, /5 (?:working days|أيام عمل)/);
      assert.match(copy, /10 (?:working days|أيام عمل)/);
      assert.match(copy, /domain is registered|حتى تسجيل النطاق/);
    }
    if (process.env.PAGES_CHECK_EXTERNAL === '1') {
      for (const address of external) {
        const response = await fetch(address, { signal: AbortSignal.timeout(20_000) });
        assert.equal(response.status, 200, address);
        await response.body?.cancel();
      }
    }
  } finally {
    await context.close();
  }
});

for (const width of [390, 1440]) {
  test(`Arabic pages use the Arabic font and RTL at ${width}px without JavaScript`, async () => {
    const context = await browser.newContext({ javaScriptEnabled: false, viewport: { width, height: 900 } });
    const tab = await context.newPage();
    try {
      for (const route of pages) {
        await tab.goto(base + 'ar/' + route);
        assert.equal(await tab.locator('html').getAttribute('lang'), 'ar');
        assert.equal(await tab.locator('html').getAttribute('dir'), 'rtl');
        const headline = tab.getByRole('heading', { level: 1 });
        assert.ok(await headline.isVisible(), route);
        const metrics = await headline.evaluate(async element => {
          await document.fonts.ready;
          const style = getComputedStyle(element);
          return {
            font: style.fontFamily,
            loaded: Array.from(document.fonts).some(font => font.family === 'Noto Sans Arabic' && font.status === 'loaded'),
            tracking: style.letterSpacing,
            width: document.documentElement.scrollWidth
          };
        });
        assert.match(metrics.font, /Noto Sans Arabic/);
        assert.equal(metrics.loaded, true, route);
        assert.equal(metrics.tracking, 'normal', route);
        assert.ok(metrics.width <= width, `${route} overflows to ${metrics.width}px`);
      }
    } finally {
      await context.close();
    }
  });
}

test('unknown paths serve the bilingual 404 with working home destinations', async () => {
  const context = await browser.newContext({ javaScriptEnabled: false });
  try {
    const tab = await context.newPage();
    assert.equal((await tab.goto(base + 'missing/nested/page/')).status(), 404);
    assert.ok(await tab.getByRole('heading', { name: 'Page not found' }).isVisible());
    assert.equal(await tab.getByRole('link', { name: 'Go to the English homepage' })
      .evaluate(link => link.href), canonicalRoot);
    assert.equal(await tab.getByRole('link', { name: 'انتقل إلى الصفحة الرئيسية بالعربية' })
      .evaluate(link => link.href), canonicalRoot + 'ar/');
  } finally {
    await context.close();
  }
});

test('a single deployment URL sets all publication metadata and the 404 base', async () => {
  const fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'orient-pages-domain-'));
  try {
    const output = path.join(fixture, 'site');
    const domain = 'https://docs.example.org/project';
    build(output, domain);
    const source = await fs.readFile(path.join(output, 'ar', 'install', 'index.html'), 'utf8');
    assert.ok(source.includes(`rel="canonical" href="${domain}/ar/install/"`));
    assert.ok(source.includes(`hreflang="en" href="${domain}/install/"`));
    assert.ok(source.includes(`property="og:image" content="${domain}/assets/social.png"`));
    const notFound = await fs.readFile(path.join(output, '404.html'), 'utf8');
    assert.ok(notFound.includes(`<base href="${domain}/">`));
  } finally {
    await fs.rm(fixture, { recursive: true, force: true });
  }
});
