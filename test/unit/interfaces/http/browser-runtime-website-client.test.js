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


function websiteFixture({ permissions, fetch, protocol = 'https:', lang = 'en' }) {
  let submit;
  const connectButton = { disabled: false, hidden: false, dataset: {} };
  const disconnectButton = { hidden: true, addEventListener() {} };
  const status = { textContent: '', dataset: {}, classList: { toggle() {} } };
  const elements = {
    'runtime-connect-form': { addEventListener(type, handler) { if (type === 'submit') submit = handler; } },
    'runtime-pairing-code': { value: '123456' },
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
  return { submit: () => submit({ preventDefault() {} }), status, connectButton, disconnectButton };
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
  assert.match(fixture.status.textContent, /permission was denied/i);
  assert.match(fixture.status.textContent, /site settings/i);
  assert.match(fixture.connectButton.textContent, /retry connection/i);
  assert.equal(fixture.connectButton.disabled, false);
  assert.equal(fixture.disconnectButton.hidden, true);

  state = 'granted';
  assert.deepEqual(requests, []);
  await fixture.submit();
  assert.deepEqual(requests, ['http://127.0.0.1:8080/browser-runtime/version']);
});

test('the Connect page distinguishes a disabled gateway from an unreachable Runtime', async () => {
  let requests = 0;
  const fixture = websiteFixture({ async fetch() { requests++; throw new TypeError('Failed to fetch'); } });
  await fixture.submit();
  assert.equal(requests, 1);
  assert.match(fixture.status.textContent, /local runtime/i);
  assert.match(fixture.status.textContent, /permission/i);
  assert.match(fixture.connectButton.textContent, /retry connection/i);
  assert.equal(fixture.connectButton.disabled, false);

  const disabled = websiteFixture({
    lang: 'ar',
    async fetch(url) {
      assert.equal(new URL(url).pathname, '/browser-runtime/version');
      return jsonResponse(503, { code: 'BROWSER_GATEWAY_UNAVAILABLE' });
    }
  });
  await disabled.submit();
  assert.equal(disabled.status.textContent, 'الاقتران من المتصفح مقفول على النسخة دي');
});

test('public browser pairing requires an HTTPS page', async () => {
  const requests = [];
  const fixture = websiteFixture({
    protocol: 'http:',
    async fetch(url) { requests.push(url); return jsonResponse(200, { apiVersion: 999 }); }
  });
  await fixture.submit();
  assert.deepEqual(requests, []);
  assert.match(fixture.status.textContent, /HTTPS/i);
});

test('the website explains when the Runtime declines pairing and asks for a new code', async () => {
  const paths = [];
  const fixture = websiteFixture({
    async fetch(url) {
      const path = new URL(url).pathname;
      paths.push(path);
      if (path === '/browser-runtime/version') return jsonResponse(200, { apiVersion: 1 });
      if (path === '/browser-runtime/pair/request') return jsonResponse(202, { requestId: 'request-fixture' });
      return jsonResponse(403, { code: 'BROWSER_PAIRING_DECLINED' });
    }
  });

  await fixture.submit();
  assert.deepEqual(paths, ['/browser-runtime/version', '/browser-runtime/pair/request', '/browser-runtime/pair/status']);
  assert.match(fixture.status.textContent, /pairing was declined.*runtime/i);
  assert.match(fixture.status.textContent, /new one-time code/i);
  assert.match(fixture.connectButton.textContent, /retry connection/i);
  assert.equal(fixture.disconnectButton.hidden, true);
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
