'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { runInNewContext } = require('node:vm');

const path = require('node:path');
const os = require('node:os');
const { build } = require('../../../../website-public/build.cjs');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-pairing-site-'));
const output = path.join(temp, 'pages');
build(output);
const websiteHtml = fs.readFileSync(path.join(output, 'connect/index.html'), 'utf8');
test.after(() => fs.rmSync(temp, { recursive: true, force: true }));
const websiteClient = fs.readFileSync(require.resolve('../../../../website-public/browser-runtime-client.js'), 'utf8');
const pairingHtml = fs.readFileSync(require.resolve('../../../../src/interfaces/http/browser-runtime-pairing.html'), 'utf8');
const pairingClient = fs.readFileSync(require.resolve('../../../../src/interfaces/http/browser-runtime-pairing.js'), 'utf8');

test('website offers a direct loopback pairing flow with an explicit one-time code', () => {
  assert.match(websiteHtml, /id="runtime-connect-form"/);
  assert.match(websiteHtml, /id="runtime-pairing-code"/);
  assert.match(websiteHtml, /one-time code|رمز لمرة واحدة/i);
  assert.match(websiteClient, /http:\/\/127\.0\.0\.1:/);
  assert.match(websiteClient, /\/browser-runtime\/pair\/request/);
  assert.match(websiteClient, /\/browser-runtime\/pair\/status/);
  assert.match(websiteClient, /\/browser-runtime\/version/);
  assert.match(websiteClient, /\/browser-runtime\/session/);
  assert.doesNotMatch(websiteClient, /localStorage|sessionStorage|document\.cookie|console\.(log|info|warn|error)/i);
});

test('Runtime pairing UI requires local approval and supports session revocation without exposing credentials', () => {
  assert.match(pairingHtml, /إدارة اقتران المتصفح/);
  assert.match(pairingClient, /browser-runtime\/local\/approve/);
  assert.match(pairingClient, /browser-runtime\/local\/revoke/);
  assert.match(pairingClient, /موافقة على هذا المتصفح/);
  assert.doesNotMatch(pairingClient, /localStorage|sessionStorage|document\.cookie|console\.(log|info|warn|error)/i);
  assert.doesNotMatch(pairingHtml, /password|token|secret/i);
});


function websiteFixture({ permissions, fetch, protocol = 'https:', lang = 'en', code = '123456' }) {
  let submit;
  let disconnect;
  const connectButton = { disabled: false, hidden: false, dataset: {} };
  const disconnectButton = {
    hidden: true,
    addEventListener(type, handler) { if (type === 'click') disconnect = handler; }
  };
  const status = { textContent: '', dataset: {}, classList: { toggle() {} } };
  const elements = {
    'runtime-connect-form': { addEventListener(type, handler) { if (type === 'submit') submit = handler; } },
    'runtime-pairing-code': { value: code },
    'runtime-connect-button': connectButton,
    'runtime-disconnect-button': disconnectButton,
    'runtime-connect-status': status
  };
  const location = { protocol };
  runInNewContext(websiteClient, {
    document: { getElementById: id => elements[id], documentElement: { lang } },
    window: { addEventListener() {}, location },
    navigator: { permissions },
    location,
    fetch
  });
  return { submit: () => submit({ preventDefault() {} }), disconnect: () => disconnect(), status, connectButton, disconnectButton };
}

function jsonResponse(status, body) {
  return { ok: status >= 200 && status < 300, async json() { return body; } };
}

test('website explains the expected browser permission before the connection attempt', () => {
  assert.match(websiteHtml, /Chrome may ask for permission/i);
  assert.match(websiteHtml, /loopback/i);
});

test('denied loopback permission shows a manual retry and stops requests until the user tries again', async () => {
  let state = 'denied';
  const requests = [];
  const fixture = websiteFixture({
    permissions: { async query() { return { state }; } },
    async fetch(url) {
      requests.push(url);
      return jsonResponse(200, { apiVersion: 999 });
    }
  });

  await fixture.submit();
  assert.deepEqual(requests, []);
  assert.match(fixture.status.textContent, /browser blocked local access/i);
  assert.match(fixture.connectButton.textContent, /retry connection/i);
  assert.equal(fixture.connectButton.disabled, false);
  assert.equal(fixture.disconnectButton.hidden, true);

  state = 'granted';
  assert.deepEqual(requests, []);
  await fixture.submit();
  assert.deepEqual(requests, ['http://127.0.0.1:8080/browser-runtime/version']);
});

const neutralArabic = 'تعذّر الاتصال. تأكد إن تطبيق ORIENT المحلي شغّال وراجع إذن الاتصال المحلي في إعدادات الموقع، ثم أعد المحاولة.';

test('a network or CORS failure uses the neutral connection message', async () => {
  const fixture = websiteFixture({
    lang: 'ar',
    async fetch() { throw new TypeError('Failed to fetch'); }
  });
  await fixture.submit();
  assert.equal(fixture.status.textContent, neutralArabic);
  assert.equal(fixture.connectButton.disabled, false);
});

test('a missing or malformed code uses validation guidance without making a request', async () => {
  const requests = [];
  for (const code of ['', '12345', 'xxxxxx']) {
    const fixture = websiteFixture({ lang: 'ar', code, async fetch(url) { requests.push(url); } });
    await fixture.submit();
    assert.equal(fixture.status.textContent, 'أدخل رمز الاقتران المكوّن من ستة أرقام.');
  }
  assert.deepEqual(requests, []);
});

test('an HTTP page tells the visitor to open HTTPS without making a request', async () => {
  const requests = [];
  const fixture = websiteFixture({
    protocol: 'http:',
    async fetch(url) { requests.push(url); }
  });
  await fixture.submit();
  assert.deepEqual(requests, []);
  assert.match(fixture.status.textContent, /open.*HTTPS/i);
});

for (const { label, endpoint, status, code, message } of [
  { label: 'wrong code', endpoint: 'request', status: 401, code: 'BROWSER_PAIRING_CODE_INVALID', message: 'رمز الاقتران غير صحيح.' },
  { label: 'declined pairing', endpoint: 'status', status: 403, code: 'BROWSER_PAIRING_DECLINED', message: 'تم رفض الاقتران من التطبيق المحلي.' },
  { label: 'expired pairing', endpoint: 'status', status: 410, code: 'BROWSER_PAIRING_EXPIRED', message: 'انتهت صلاحية طلب الاقتران.' }
]) {
  test(`a readable ${label} response explains the error and asks for a new code`, async () => {
    const paths = [];
    const fixture = websiteFixture({
      lang: 'ar',
      async fetch(url) {
        const pathname = new URL(url).pathname;
        paths.push(pathname);
        if (pathname.endsWith('/' + endpoint)) return jsonResponse(status, { code });
        if (pathname.endsWith('/version')) return jsonResponse(200, { apiVersion: 1 });
        return jsonResponse(202, { requestId: 'request-fixture' });
      }
    });
    await fixture.submit();
    assert.equal(paths.at(-1), '/browser-runtime/pair/' + endpoint);
    assert.notEqual(fixture.status.textContent, neutralArabic);
    assert.equal(fixture.status.textContent, message + ' أنشئ كودًا جديدًا وأعد المحاولة.');
    assert.equal(fixture.connectButton.textContent, 'إعادة محاولة الاتصال');
    assert.equal(fixture.disconnectButton.hidden, true);
  });
}

test('an incompatible version tells the visitor to update the Runtime', async () => {
  for (const versionResponse of [
    jsonResponse(200, { apiVersion: 999 }),
    jsonResponse(426, { code: 'BROWSER_VERSION_INCOMPATIBLE' })
  ]) {
    const paths = [];
    const fixture = websiteFixture({
      async fetch(url) { paths.push(new URL(url).pathname); return versionResponse; }
    });
    await fixture.submit();
    assert.deepEqual(paths, ['/browser-runtime/version']);
    assert.match(fixture.status.textContent, /incompatible.*update.*Runtime/i);
  }
});

test('an unrecognized readable Runtime error does not use the network message', async () => {
  const fixture = websiteFixture({ lang: 'ar', async fetch() { return jsonResponse(429, { code: 'BROWSER_PAIRING_RATE_LIMITED' }); } });
  await fixture.submit();
  assert.equal(fixture.status.textContent, 'تعذّر إكمال الطلب. أعد المحاولة.');
});

test('the local Runtime pairing screen gives the user a decline action', () => {
  assert.match(pairingClient, /رفض الاقتران/);
  assert.match(pairingClient, /browser-runtime\/local\/decline/);
});

test('connection is shown only after session verification and every request goes to one loopback port', async () => {
  const requests = [];
  const fixture = websiteFixture({
    async fetch(url, options) {
      requests.push({ url, options });
      if (url.endsWith('/version')) return jsonResponse(200, { apiVersion: 1 });
      if (url.endsWith('/request')) return jsonResponse(202, { requestId: 'request-fixture' });
      if (url.endsWith('/status')) return jsonResponse(200, { status: 'paired', token: 'token-fixture' });
      assert.equal(fixture.disconnectButton.hidden, true);
      return jsonResponse(200, { session: { expiresAt: '2026-12-19T12:00:00Z', role: 'user' } });
    }
  });
  await fixture.submit();
  assert.equal(requests.length, 4);
  assert.ok(requests.every(({ url, options }) => new URL(url).origin === 'http://127.0.0.1:8080' &&
    options.credentials === 'omit' && options.redirect === 'error'));
  assert.equal(requests[3].options.headers.Authorization, 'Bearer token-fixture');
  assert.match(fixture.status.textContent, /^Connected\./);
  assert.equal(fixture.disconnectButton.hidden, false);
});


test('opaque connection failures offer site permission settings when permission queries are unsupported', async () => {
  const queried = [];
  const fixture = websiteFixture({
    lang: 'ar',
    permissions: { async query({ name }) { queried.push(name); throw new TypeError('Unsupported permission name'); } },
    async fetch() { throw new TypeError('Failed to fetch'); }
  });
  await fixture.submit();
  assert.equal(queried.length, 2);
  assert.match(fixture.status.textContent, /إذن الاتصال المحلي في إعدادات الموقع/);
  assert.doesNotMatch(fixture.status.textContent, /المتصفح منع/);
});

test('failed disconnect tells the user to close the session in the local Runtime', async () => {
  for (const revoked of [false, true]) {
    const fixture = websiteFixture({
      lang: 'ar',
      async fetch(url, options) {
        if (options.method === 'DELETE') {
          return revoked ? jsonResponse(200, { revoked: true }) : jsonResponse(500, {});
        }
        if (url.endsWith('/version')) return jsonResponse(200, { apiVersion: 1 });
        if (url.endsWith('/request')) return jsonResponse(202, { requestId: 'request-fixture' });
        if (url.endsWith('/status')) return jsonResponse(200, { status: 'paired', token: 'token-fixture' });
        return jsonResponse(200, { session: { expiresAt: '2026-12-19T12:00:00Z' } });
      }
    });
    await fixture.submit();
    assert.equal(fixture.disconnectButton.hidden, false);
    await fixture.disconnect();
    assert.equal(fixture.disconnectButton.hidden, true);
    assert.equal(fixture.connectButton.hidden, false);
    assert.equal(fixture.status.textContent, revoked
      ? 'تم قطع الاتصال وإلغاء جلسة المتصفح.'
      : 'تم قطع الاتصال في الصفحة. أغلق الجلسة من نواة التشغيل المحلية.');
  }
});

test('a readable gateway-unavailable response displays the disabled pairing message', async () => {
  const fixture = websiteFixture({
    lang: 'ar',
    async fetch() { return jsonResponse(503, { code: 'BROWSER_GATEWAY_UNAVAILABLE' }); }
  });
  await fixture.submit();
  assert.equal(fixture.status.textContent, 'الاقتران من المتصفح مقفول على النسخة دي');
});
