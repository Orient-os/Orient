'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  parseBrowserRuntimeOrigin,
  isLoopbackAddress,
  validateBrowserRuntimeRequest,
  validateLocalRuntimeRequest
} = require('../../../../src/interfaces/http/browser-runtime-origin-policy');

test('browser Runtime accepts one dedicated HTTPS origin and rejects the shared Pages origin', () => {
  assert.equal(parseBrowserRuntimeOrigin('https://orient.example'), 'https://orient.example');
  assert.equal(parseBrowserRuntimeOrigin(undefined), null);
  for (const origin of [
    '*', 'https://orient.example/path', 'http://orient.example',
    'https://orient.example;https://app.orient.example',
    'https://orient-os.github.io', 'https://orient-os.github.io/Orient/', 'https://127.0.0.1'
  ]) assert.throws(() => parseBrowserRuntimeOrigin(origin), /origin|domain/i);
});

test('loopback address validation accepts IPv4, IPv6, and IPv4-mapped loopback only', () => {
  assert.equal(isLoopbackAddress('127.0.0.1'), true);
  assert.equal(isLoopbackAddress('127.23.4.5'), true);
  assert.equal(isLoopbackAddress('::1'), true);
  assert.equal(isLoopbackAddress('::ffff:127.0.0.1'), true);
  assert.equal(isLoopbackAddress('192.168.1.10'), false);
  assert.equal(isLoopbackAddress('::ffff:192.168.1.10'), false);
  assert.equal(isLoopbackAddress('unknown'), false);
});

test('browser Runtime requests require an allowlisted origin and loopback peer/Host', () => {
  const allowedOrigin = 'https://orient.example';
  const valid = {
    method: 'GET',
    headers: {
      origin: 'https://orient.example',
      host: '127.0.0.1:43127'
    },
    socket: { remoteAddress: '127.0.0.1' }
  };
  assert.deepEqual(
    validateBrowserRuntimeRequest(valid, { allowedOrigin, port: 43127 }),
    { ok: true, origin: 'https://orient.example' }
  );

  assert.equal(
    validateBrowserRuntimeRequest({
      ...valid,
      headers: { ...valid.headers, origin: 'https://evil.example' }
    }, { allowedOrigin, port: 43127 }).code,
    'BROWSER_ORIGIN_REJECTED'
  );

  assert.equal(
    validateBrowserRuntimeRequest({
      ...valid,
      headers: { ...valid.headers, host: '192.168.1.5:43127' }
    }, { allowedOrigin, port: 43127 }).code,
    'BROWSER_HOST_REJECTED'
  );

  assert.equal(
    validateBrowserRuntimeRequest({
      ...valid,
      socket: { remoteAddress: '192.168.1.20' }
    }, { allowedOrigin, port: 43127 }).code,
    'BROWSER_PEER_REJECTED'
  );
});

test('browser Runtime requests reject proxy forwarding headers to prevent authority confusion', () => {
  const result = validateBrowserRuntimeRequest({
    method: 'GET',
    headers: {
      origin: 'https://orient.example',
      host: '127.0.0.1:43127',
      'x-forwarded-host': 'orient.example'
    },
    socket: { remoteAddress: '127.0.0.1' }
  }, { allowedOrigin: 'https://orient.example', port: 43127 });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'BROWSER_FORWARDING_HEADER_REJECTED');
});

test('browser origins cannot contain a wildcard hostname', () => {
  assert.throws(() => parseBrowserRuntimeOrigin('https://*.orient.example'), /origin/i);
});

test('browser and approval routes require a canonical loopback Host authority', () => {
  const origin = 'https://orient.example';
  const port = 43127;
  for (const host of ['127.0.0.1:43127/', '127.0.0.1:043127']) {
    const request = { headers: { host, origin }, socket: { remoteAddress: '127.0.0.1', localPort: port } };
    assert.equal(validateBrowserRuntimeRequest(request, { allowedOrigin: origin, port }).code, 'BROWSER_HOST_REJECTED');
    assert.equal(validateLocalRuntimeRequest(request).code, 'BROWSER_HOST_REJECTED');
  }
});

function startRuntime(origin, host = '127.0.0.1', port = '8080') {
  const { spawnSync } = require('node:child_process');
  return spawnSync(process.execPath, [require.resolve('../../../../app.js')], {
    env: { ...process.env, ORIENT_BROWSER_RUNTIME_ORIGIN: origin, HOST: host, PORT: port },
    encoding: 'utf8',
    timeout: 5_000
  });
}

test('Runtime startup rejects shared github.io and is-a.dev origins before storage setup', () => {
  for (const origin of ['https://orient-os.github.io/Orient/', 'https://orient-os.is-a.dev', 'https://is-a.dev']) {
    const result = startRuntime(origin);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /github\.io and is-a\.dev are shared domains.*registered HTTPS domain/i);
  }
});

test('Runtime pairing startup requires literal 127.0.0.1 and fixed port 8080', () => {
  for (const [host, port] of [['localhost', '8080'], ['127.0.0.1', '8081']]) {
    const result = startRuntime('https://orient.example', host, port);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /requires HOST=127\.0\.0\.1 and PORT=8080/);
  }
});
