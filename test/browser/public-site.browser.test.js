'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { after, before, test } = require('node:test');
const { chromium } = require('playwright');
const { build } = require('../../website-public/build.cjs');

const pages = ['', 'product/', 'approvals/', 'privacy/', 'android/', 'install/', 'connect/', 'about/', 'terms/', 'reports/', 'contact/'];
const routes = [...pages, ...pages.map(route => 'ar/' + route)];
const canonicalBase = new URL(process.env.ORIENT_SITE_URL || 'https://orient-os.github.io/Orient/');
if (!canonicalBase.pathname.endsWith('/')) canonicalBase.pathname += '/';
const canonicalRoot = canonicalBase.href;
const prefix = '/Orient/';
const types = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2',
  '.js': 'application/javascript', '.webp': 'image/webp', '.mp4': 'video/mp4', '.webm': 'video/webm'
};
const personal = {
  recordedAt: '2026-12-26T11:28:13.584828Z',
  duration: 24.8,
  width: 1440,
  height: 900,
  mp4Codec: 'avc1.640028'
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
    ? { executablePath: process.env.PUBLIC_TEST_CHROMIUM, args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] }
    : {});
});

after(async () => {
  await browser?.close();
  if (server?.listening) await new Promise(resolve => server.close(resolve));
  if (temp) await fs.rm(temp, { recursive: true, force: true });
});

test('Pages artifact exposes only the twenty-two public documents, 404 and public assets', async () => {
  const files = (await fs.readdir(artifact, { recursive: true, withFileTypes: true }))
    .filter(entry => entry.isFile())
    .map(entry => path.relative(artifact, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'));
  assert.deepEqual(files.filter(file => file.endsWith('.html')).sort(), ['404.html', ...routes.map(route => route + 'index.html')].sort());
  assert.ok(files.includes('.nojekyll'));
  // The recorded claims are tied to the reviewed media, not merely its filename.
  const mediaDigests = {
    'workbench-recording.webm': '4826cb0a6ac635c26618b9c6e3373e3fd7f12611e2617f6166b18925e030466b',
    'workbench-recording.mp4': 'e1937d44ad88a8bf0d27df34c814a3e7ed3aaed5d64ec109138e3551082421ef',
    'workbench-audit.webp': 'f15d8e26a2144fabd9f68231a8dcb49d81d6bcc41b861c3eb6b49a1de70dee03',
    'personal-recording.webm': '3fa4db1a2451fb1c5b84b64fdea33f90f111dd126916ff8232a275ab53dea6b9',
    'personal-recording.mp4': '4fb5229f1b6845ced5e50cd9906bafd6dc0ee70bc4b0c462366c654b870e4a3c',
    'personal-assistant.webp': '2c38b2ca4ab2472b1d52af94527c2515905c7dcbb480a08f0f57cfd82c73ce95'
  };
  for (const [name, expected] of Object.entries(mediaDigests)) {
    const data = await fs.readFile(path.join(artifact, 'assets', name));
    assert.equal(createHash('sha256').update(data).digest('hex'), expected, name);
  }
  assert.ok(files.every(file => file === '.nojekyll' || file.endsWith('/index.html') ||
    file === 'index.html' || file === '404.html' || /^assets\/[\w-]+\.(?:css|js|png|svg|webp|webm|mp4|woff2|txt)$/.test(file)));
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
      const homepage = route === '' || route === 'ar/';
      const pairingPage = route === 'connect/' || route === 'ar/connect/';
      assert.equal(await tab.locator('script').count(), Number(homepage || pairingPage), route);
      assert.equal(await tab.locator('form').count(), Number(pairingPage), route);
      if (pairingPage) assert.ok(await tab.locator('#runtime-connect-button').isDisabled());
      if (homepage) {
        assert.equal(await tab.locator('main input, main textarea').count(), 0);
        const link = tab.locator('#open-recording');
        assert.ok(await link.isVisible());
        assert.match(await link.getAttribute('href'), /assets\/workbench-recording\.webm$/);
        assert.ok(await tab.locator('#recorded-evidence').isVisible());
        assert.ok(await tab.locator('#open-personal-recording').isVisible());
        assert.match(await tab.locator('#open-personal-recording').getAttribute('href'), /assets\/personal-recording\.webm$/);
        assert.match(await tab.locator('#recorded-personal noscript a').getAttribute('href'), /assets\/personal-recording\.mp4$/);
        assert.match(await tab.locator('#recorded-demo noscript a').getAttribute('href'), /assets\/workbench-recording\.mp4$/);
      }
      assert.doesNotMatch(await tab.content(), /ORIENT\s+ONE/iu);
      assert.equal(await tab.locator('.bar nav a').count(), pages.length);
      assert.equal(await tab.locator('.site-footer nav a').count(), pages.length);
      assert.ok(await tab.locator('link[rel=preload][as=font]').count());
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
      for (const element of await tab.locator('a[href], link[rel="stylesheet"], link[rel="icon"], link[rel="preload"], img[src], script[src]').all()) {
        const href = await element.getAttribute('href') ?? await element.getAttribute('src');
        const url = new URL(href, address);
        if (href === 'http://127.0.0.1:8080/runtime/pairing') {
          assert.match(route, /^(?:ar\/)?connect\/$/);
          assert.equal(await element.getAttribute('rel'), 'noopener noreferrer');
          continue;
        }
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
    await tab.locator('.bar nav').getByRole('link', { name: 'Guide', exact: true }).click();
    assert.equal(tab.url(), base + 'install/');
    await tab.getByRole('link', { name: 'العربية' }).click();
    assert.equal(tab.url(), base + 'ar/install/');
    const installCopy = await tab.locator('main').innerText();
    assert.match(installCopy, /Node\.js 22/);
    assert.match(installCopy, /16 حرفًا/);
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
  test(`all localized pages fit and render with self-hosted fonts at ${width}px`, async () => {
    const context = await browser.newContext({ javaScriptEnabled: false, viewport: { width, height: 900 } });
    const tab = await context.newPage();
    try {
      for (const route of routes) {
        const arabic = route.startsWith('ar/');
        assert.equal((await tab.goto(base + route)).status(), 200);
        assert.equal(await tab.locator('html').getAttribute('lang'), arabic ? 'ar' : 'en');
        assert.equal(await tab.locator('html').getAttribute('dir'), arabic ? 'rtl' : 'ltr');
        const headline = tab.getByRole('heading', { level: 1 });
        assert.ok(await headline.isVisible(), route);
        const metrics = await headline.evaluate(async (element, ar) => {
          await document.fonts.ready;
          const style = getComputedStyle(element);
          const family = ar ? 'IBM Plex Sans Arabic' : 'Instrument Sans';
          return {
            font: style.fontFamily,
            loaded: Array.from(document.fonts).some(font => font.family === family && font.status === 'loaded'),
            tracking: style.letterSpacing,
            color: style.color,
            width: document.documentElement.scrollWidth
          };
        }, arabic);
        assert.match(metrics.font, arabic ? /IBM Plex Sans Arabic/ : /Instrument Sans/);
        assert.doesNotMatch(metrics.font, /Arial/i);
        assert.equal(metrics.loaded, true, route);
        assert.equal(metrics.color, 'rgb(23, 25, 26)', route);
        if (arabic) assert.equal(metrics.tracking, 'normal', route);
        assert.ok(metrics.width <= width, `${route} overflows to ${metrics.width}px`);
      }
    } finally {
      await context.close();
    }
  });
}

for (const language of ['en', 'ar']) {
  test(`recorded local audit is truthful, playable and keyboard-accessible: ${language}`, async () => {
    const ar = language === 'ar';
    const context = await browser.newContext({ viewport: { width: 390, height: 900 } });
    try {
      const tab = await context.newPage();
      const requests = [];
      const pageErrors = [];
      tab.on('request', request => requests.push({ url: request.url(), method: request.method() }));
      tab.on('pageerror', error => pageErrors.push(error.message));
      await tab.goto(base + (ar ? 'ar/' : ''), { waitUntil: 'networkidle' });
      const mediaUrl = new URL(await tab.locator('#open-recording').getAttribute('href'), tab.url()).href;
      assert.equal(await tab.locator('main form, main input, main textarea').count(), 0);
      assert.equal(await tab.locator('#request-form, #approval-card, #approve, #deny, #receipt, #reset').count(), 0);
      assert.equal(await tab.locator('main button').count(), 2, 'only the two recording close controls may be buttons');
      assert.match(await tab.locator('#recording-label').innerText(), ar ? /مسجل.*المحلي.*قراءة فقط/u : /Recorded.*local.*read-only/);
      assert.match(await tab.locator('#recorded-demo .recording-copy').innerText(), ar ? /دون استخدام نموذج/u : /model provider set to none/);
      assert.equal(await tab.locator('#recorded-demo time').getAttribute('datetime'), '2026-12-25T22:30:55.942Z');
      assert.equal(await tab.locator('#recorded-revision').innerText(), 'dc9fe2046941da5e78a411ea47d0f4525acd69b7');
      assert.equal(await tab.locator('#recorded-revision').getAttribute('href'),
        'https://github.com/Orient-os/Orient/commit/dc9fe2046941da5e78a411ea47d0f4525acd69b7');
      assert.equal(await tab.locator('#recorded-task').innerText(), '5935105d-d276-4c42-9df4-4e394ae79b10');
      assert.equal(await tab.locator('#recorded-status').innerText(), ar ? 'مكتملة' : 'Completed');
      assert.equal(await tab.locator('#recorded-goal').innerText(),
        'افحص المشروع الحالي قراءة فقط، واكتشف بنيته والاختبارات المتاحة، ثم أعطني ملخصًا بالأدلة والفجوات دون تعديل أي ملف.');
      assert.match(await tab.locator('#recorded-api').innerText(), /201.*200.*200/s);
      assert.match(await tab.locator('#recorded-observations').innerText(), /AGENT\.md/);
      assert.match(await tab.locator('#recorded-events').innerText(), /37.*execution\.step\.completed.*execution\.completed/s);
      assert.match(await tab.locator('#recorded-limits').innerText(), ar ? /لم تُشغّل الاختبارات أو البناء/u : /Tests and builds were not run/);
      assert.match(await tab.locator('#recorded-persistence').innerText(), ar ? /لم تتغير ملفات المشروع المتتبعة/u : /Tracked project files were unchanged/);
      assert.equal(await tab.locator('#recorded-install').evaluate(link => link.href), base + (ar ? 'ar/install/' : 'install/'));
      assert.equal(await tab.locator('#recording-dialog video').getAttribute('src'), null, 'video is not loaded before explicit playback');
      const sources = await tab.locator('#recording-dialog video source').evaluateAll(elements => elements.map(element => ({
        source: new URL(element.dataset.src, document.baseURI).href, type: element.type, src: element.getAttribute('src')
      })));
      assert.deepEqual(sources, [
        { source: mediaUrl, type: 'video/webm; codecs="vp9"', src: null },
        { source: base + 'assets/workbench-recording.mp4', type: 'video/mp4; codecs="avc1.64002a"', src: null }
      ]);
      assert.equal(await tab.evaluate(() => document.documentElement.scrollWidth), 390);
      const initialRequests = requests.slice();
      assert.ok(initialRequests.every(({url, method}) => url.startsWith(base) && method === 'GET'));
      assert.ok(initialRequests.every(({ url }) => !/recording\.(webm|mp4)$/.test(url)),
        'no recording media is requested before explicit playback');
      requests.length = 0;

      const open = tab.locator('#open-recording');
      await open.focus();
      await tab.keyboard.press('Enter');
      assert.equal(await tab.locator('#recording-dialog').evaluate(dialog => dialog.open), true);
      assert.equal(await tab.evaluate(() => document.activeElement.id), 'close-recording');
      const source = await tab.locator('#recording-dialog video').getAttribute('src');
      assert.equal(new URL(source, tab.url()).href, mediaUrl);
      assert.equal((await fetch(mediaUrl)).headers.get('content-type'), 'video/webm');
      assert.equal((await fetch(sources[1].source)).headers.get('content-type'), 'video/mp4');
      await tab.waitForFunction(() => {
        const video = document.querySelector('#recording-dialog video');
        return video.readyState >= 2 && video.videoWidth === 1600 && video.videoHeight === 1300
          && Math.abs(video.duration - 15.92) < 0.1;
      });
      await tab.waitForFunction(() => document.querySelector('#recording-dialog video').currentTime > 0.25);
      assert.equal(await tab.locator('#recording-dialog video').evaluate(video => video.currentSrc), mediaUrl);
      assert.equal(await tab.evaluate(() => document.documentElement.scrollWidth), 390);
      await tab.keyboard.press('Escape');
      assert.equal(await tab.locator('#recording-dialog').evaluate(dialog => dialog.open), false);
      await tab.waitForFunction(() => {
        const video = document.querySelector('#recording-dialog video');
        return video.getAttribute('src') === null && video.readyState === 0 && video.paused && video.currentTime === 0;
      });
      assert.equal(await tab.evaluate(() => document.activeElement.id), 'open-recording');
      // The explicit close control also restores focus and releases the video.
      await open.click();
      await tab.locator('#close-recording').click();
      await tab.waitForFunction(() => !document.querySelector('#recording-dialog').open && document.querySelector('#recording-dialog video')?.getAttribute('src') === null);
      assert.equal(await tab.evaluate(() => document.activeElement.id), 'open-recording');
      assert.ok(requests.length > 0, 'playback must load the actual recorded media');
      assert.ok(requests.every(({ url, method }) => url === mediaUrl && method === 'GET'),
        'opening/closing the recording must make only static video GET requests');
      assert.deepEqual(pageErrors, []);
    } finally {
      await context.close();
    }
  });
}

for (const language of ['en', 'ar']) {
  test(`personal recording is primary, truthful, playable and keyboard-accessible: ${language}`, async () => {
    const ar = language === 'ar';
    const context = await browser.newContext({ viewport: { width: 390, height: 900 } });
    try {
      const tab = await context.newPage();
      const requests = [], errors = [];
      tab.on('pageerror', error => errors.push(error.message));
      tab.on('request', request => requests.push({ url: request.url(), method: request.method() }));
      await tab.goto(base + (ar ? 'ar/' : ''), { waitUntil: 'networkidle' });
      assert.equal(await tab.locator('.hero a.primary').getAttribute('href'), '#recorded-personal');
      assert.ok(await tab.locator('#recorded-personal').evaluate((personal, auditId) =>
        Boolean(personal.compareDocumentPosition(document.getElementById(auditId)) & Node.DOCUMENT_POSITION_FOLLOWING), 'recorded-demo'));
      assert.match(await tab.locator('#personal-label').innerText(), ar ? /حساب مستخدم عادي/u : /personal account/);
      assert.match(await tab.locator('#recorded-personal .recording-copy').innerText(), ar ? /دون استخدام نموذج/u : /model provider set to none/);
      assert.match(await tab.locator('#personal-flow').innerText(), /The workshop begins at 10:30\./);
      assert.match(await tab.locator('#personal-flow').innerText(), ar ? /السطر المطابق.*واحدًا من ثلاثة.*إعادة التحميل/u : /matching line.*one of three.*after reload/s);
      assert.match(await tab.locator('#personal-limits').innerText(), /ORIENT_ANSWER_ONLY_ENABLED=1.*ORIENT_PERSONAL_UI_ENABLED=1/s);
      assert.match(await tab.locator('#personal-limits').innerText(), /Linux.*JSON.*SQLite/s);
      assert.match(await tab.locator('#personal-limits').innerText(), ar ? /استدلالًا حيًا.*مستضافًا.*الأجهزة الفعلية/u : /not live inference.*hosted assistant.*physical-device synchronization/);
      assert.equal(await tab.locator('#personal-revision a').innerText(), '124ffb14eff30964345474c0d7b23563c23daa15');
      assert.equal(await tab.locator('#personal-revision a').getAttribute('href'), 'https://github.com/Orient-os/Orient/commit/124ffb14eff30964345474c0d7b23563c23daa15');
      const sourceContrast = await tab.locator('#personal-revision a').evaluate(link => {
        const luminance = color => {
          const rgb = color.match(/\d+/g).slice(0, 3).map(channel => {
            const value = Number(channel) / 255;
            return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
          });
          return rgb[0] * 0.2126 + rgb[1] * 0.7152 + rgb[2] * 0.0722;
        };
        const foreground = luminance(getComputedStyle(link).color);
        const background = luminance(getComputedStyle(link.closest('.recording')).backgroundColor);
        return (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05);
      });
      assert.ok(sourceContrast >= 4.5, 'source revision link must meet text contrast: ' + sourceContrast);
      assert.equal(await tab.locator('#recorded-personal time').getAttribute('datetime'), personal.recordedAt);
      assert.equal(await tab.locator('main form, main input, main textarea').count(), 0);
      assert.ok(requests.every(({ url, method }) => url.startsWith(base) && method === 'GET' && !/recording\.(webm|mp4)$/.test(url)));
      assert.equal(await tab.locator('video[src], video source[src]').count(), 0);
      const video = tab.locator('#personal-recording-dialog video');
      const mediaUrl = base + 'assets/personal-recording.webm';
      assert.deepEqual(await video.locator('source').evaluateAll(elements => elements.map(element => ({
        source: new URL(element.dataset.src, document.baseURI).href, type: element.type, src: element.getAttribute('src')
      }))), [
        { source: mediaUrl, type: 'video/webm; codecs="vp9"', src: null },
        { source: base + 'assets/personal-recording.mp4', type: 'video/mp4; codecs="' + personal.mp4Codec + '"', src: null }
      ]);
      requests.length = 0;
      await tab.locator('#open-personal-recording').focus();
      await tab.keyboard.press('Enter');
      assert.ok(await tab.locator('#personal-recording-dialog').evaluate(dialog => dialog.open));
      assert.equal(await tab.locator('#recording-dialog').evaluate(dialog => dialog.open), false);
      assert.equal(await tab.evaluate(() => document.activeElement.id), 'close-personal-recording');
      assert.equal(await video.evaluate(element => element.src), mediaUrl);
      await tab.waitForFunction(({ width, height, duration }) => {
        const video = document.querySelector('#personal-recording-dialog video');
        return video.readyState >= 2 && video.videoWidth === width && video.videoHeight === height &&
          Math.abs(video.duration - duration) < 0.1 && video.currentTime > 0.25;
      }, personal);
      assert.equal(await tab.evaluate(() => document.documentElement.scrollWidth), 390);
      await tab.keyboard.press('Escape');
      await tab.waitForFunction(() => !document.querySelector('#personal-recording-dialog').open &&
        document.querySelector('#personal-recording-dialog video').getAttribute('src') === null &&
        document.querySelector('#personal-recording-dialog video').readyState === 0 &&
        document.querySelector('#personal-recording-dialog video').paused);
      assert.equal(await tab.evaluate(() => document.activeElement.id), 'open-personal-recording');
      assert.ok(requests.length > 0 && requests.every(({ url, method }) => url === mediaUrl && method === 'GET'));
      await tab.locator('#open-recording').click();
      assert.ok(await tab.locator('#recording-dialog').evaluate(dialog => dialog.open));
      assert.equal(await video.getAttribute('src'), null);
      await tab.locator('#close-recording').click();
      await tab.waitForFunction(() => document.activeElement.id === 'open-recording');
      await tab.locator('#open-personal-recording').click();
      await tab.locator('#close-personal-recording').click();
      await tab.waitForFunction(() => document.activeElement.id === 'open-personal-recording' &&
        document.querySelector('#personal-recording-dialog video').getAttribute('src') === null);
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  });
}

test('recording chooses the supported codec in priority order and releases the source', async () => {
  for (const clip of [
    { trigger: '#open-recording', dialog: '#recording-dialog', close: '#close-recording', asset: 'workbench-recording', width: 1600, height: 1300, duration: 15.92, mp4Codec: 'avc1.64002a' },
    { trigger: '#open-personal-recording', dialog: '#personal-recording-dialog', close: '#close-personal-recording', asset: 'personal-recording', ...personal }
  ]) for (const [available, expected] of [
    [['webm', 'mp4'], 'webm'],
    [['webm'], 'webm'],
    [['mp4'], 'mp4']
  ]) {
    const context = await browser.newContext();
    try {
      const tab = await context.newPage();
      const nativeSupport = await tab.evaluate(mp4Codec => {
        const video = document.createElement('video');
        return { webm: video.canPlayType('video/webm; codecs="vp9"'),
          mp4: video.canPlayType('video/mp4; codecs="' + mp4Codec + '"') };
      }, clip.mp4Codec);
      // Override only capability reporting, not actual media playback or requests.
      await tab.addInitScript(codecs => {
        HTMLMediaElement.prototype.canPlayType = type =>
          codecs.some(codec => type.startsWith('video/' + codec + ';')) ? 'probably' : '';
      }, available);
      await tab.goto(base, { waitUntil: 'networkidle' });
      const requests = [];
      tab.on('request', request => requests.push({ url: request.url(), method: request.method() }));
      await tab.locator(clip.trigger).click();
      const video = tab.locator(clip.dialog + ' video');
      const selected = base + 'assets/' + clip.asset + '.' + expected;
      assert.equal(await video.evaluate(element => element.src), selected);
      // CI Chromium does not decode proprietary H.264. Still verify its
      // selection/request when advertised; where available, verify real playback.
      if (nativeSupport[expected]) {
        await tab.waitForFunction(({ dialog, width, height, duration }) => {
          const element = document.querySelector(dialog + ' video');
          return element.readyState >= 2 && element.videoWidth === width &&
            element.videoHeight === height && Math.abs(element.duration - duration) < 0.1 &&
            element.currentTime > 0.25;
        }, clip);
      }
      await tab.locator(clip.close).click();
      await tab.waitForFunction(dialog => !document.querySelector(dialog).open &&
        document.querySelector(dialog + ' video').getAttribute('src') === null &&
        document.querySelector(dialog + ' video').readyState === 0 && document.querySelector(dialog + ' video').paused, clip.dialog);
      assert.equal(await tab.evaluate(() => document.activeElement.id), clip.trigger.slice(1));
      assert.ok(requests.length > 0, 'the chosen static asset must be requested');
      assert.ok(requests.every(({ url, method }) => url === selected && method === 'GET'));
    } finally {
      await context.close();
    }
  }
});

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

test('the public Connect page cannot read a disabled Runtime status and shows the neutral message', async t => {
  const createRuntimeServer = require('../../src/interfaces/http/server');
  const runtime = createRuntimeServer({ memoryRoutes: {}, agentRoutes: {} });
  await new Promise((resolve, reject) => runtime.listen(0, '127.0.0.1', resolve).once('error', reject));
  t.after(() => {
    runtime.closeAllConnections();
    return new Promise(resolve => runtime.close(resolve));
  });

  const runtimeOrigin = 'http://127.0.0.1:' + runtime.address().port;
  const publicOrigin = 'https://orient.example';
  const requests = [];
  runtime.prependListener('request', req => requests.push({ origin: req.headers.origin, url: req.url }));

  const context = await browser.newContext();
  t.after(() => context.close());
  await context.route(publicOrigin + '/**', async route => {
    const pathname = new URL(route.request().url()).pathname;
    const response = await route.fetch({ url: new URL(pathname, base).href });
    // Point the public fixture at the ephemeral Runtime port without altering
    // the browser's native fetch, CORS handling or the Runtime response.
    if (pathname.endsWith('/connect/') || pathname.endsWith('/browser-runtime-client.js')) {
      const body = (await response.text()).replaceAll('http://127.0.0.1:8080', runtimeOrigin);
      await route.fulfill({ response, body });
      return;
    }
    await route.fulfill({ response });
  });

  const tab = await context.newPage();
  // Allow loopback for this test origin so a network-permission denial cannot
  // satisfy an assertion intended to verify the Runtime's CORS policy.
  const cdp = await context.newCDPSession(tab);
  const { targetInfo } = await cdp.send('Target.getTargetInfo');
  for (const name of ['loopback-network', 'local-network-access']) {
    await cdp.send('Browser.setPermission', {
      permission: { name }, setting: 'granted', origin: publicOrigin, browserContextId: targetInfo.browserContextId
    }).catch(error => {
      if (!/invalid permissiondescriptor name|unknown permission/i.test(error.message)) throw error;
    });
  }
  const diagnostics = [];
  tab.on('console', message => diagnostics.push(message.text()));
  tab.setDefaultTimeout(8_000);
  tab.setDefaultNavigationTimeout(8_000);
  await tab.goto(publicOrigin + prefix + 'ar/connect/');
  await tab.locator('#runtime-pairing-code').fill('123456');
  const [failure] = await Promise.all([
    tab.waitForEvent('requestfailed', request => request.url().endsWith('/browser-runtime/version')),
    tab.locator('#runtime-connect-button').click()
  ]);
  assert.ok(failure.failure());
  assert.ok(diagnostics.some(message => message.includes('Access-Control-Allow-Origin')), diagnostics.join('\n'));
  await tab.waitForFunction(() => document.querySelector('#runtime-connect-status').textContent ===
    'تعذّر الاتصال. تأكد إن تطبيق ORIENT المحلي شغّال وراجع إذن الاتصال المحلي في إعدادات الموقع، ثم أعد المحاولة.');
  assert.ok(requests.length, 'The request must reach the Runtime');
  assert.ok(requests.every(({ origin, url }) => origin === publicOrigin && url === '/browser-runtime/version'));

  await tab.goto(runtimeOrigin + '/runtime/pairing');
  await tab.waitForFunction(() => document.querySelector('#status').textContent ===
    'الاقتران من المتصفح مقفول على النسخة دي');
  assert.equal(await tab.locator('#create-code').isDisabled(), true);
});
