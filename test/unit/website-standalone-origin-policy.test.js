'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');

const repoRoot = path.resolve(__dirname, '../..');
const { assertLocalHttpHost } = require('../../src/core/config/local-bind-policy');
const { createOwnerServer } = require('../../server');

const BOOTSTRAP = ['temporary', 'owner', 'test', 'password'].join('-');

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stageStandalone(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-standalone-policy-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.cpSync(path.join(repoRoot, 'src'), path.join(root, 'src'), { recursive: true });
  for (const file of ['server.js', 'package.json']) {
    fs.copyFileSync(path.join(repoRoot, file), path.join(root, file));
  }
  fs.mkdirSync(path.join(root, 'data', 'agent'), { recursive: true });
  const env = { ...process.env };
  for (const key of ['HOST', 'ORIENT_HOST', 'PORT', 'ORIENT_DATA_DIR',
    'ORIENT_OWNER_BOOTSTRAP_PASSWORD', 'ORIENT_OWNER_PASSWORD']) {
    delete env[key];
  }
  env.NODE_PATH = path.join(repoRoot, 'node_modules');
  env.ORIENT_DATA_DIR = path.join(root, 'owner-data');
  env.ORIENT_OWNER_BOOTSTRAP_PASSWORD = BOOTSTRAP;
  env.ORIENT_PERSISTENCE = 'json';
  env.PORT = '0';
  return { root, env };
}

function runStandaloneUntilEvent(root, env, timeoutMs = 8000) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [path.join(root, 'server.js')], {
      cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true
    });
    let stdout = '';
    let stderr = '';
    let done = false;
    let timer;
    const finish = async (kind, details = {}) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (child.exitCode === null && child.signalCode === null) {
        child.kill();
        await Promise.race([
          new Promise(done => child.once('exit', done)),
          new Promise(done => setTimeout(done, 2000))
        ]);
      }
      resolve({ kind, stdout, stderr, ...details });
    };
    timer = setTimeout(() => finish('timeout'), timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      stdout += chunk;
      if (stdout.includes('ORIENT website + owner authentication running at http://')) finish('started');
    });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.once('close', (code, signal) => finish('exit', { code, signal }));
    child.once('error', error => finish('spawn-error', { error }));
  });
}

function postRaw(port, requestPath, headers, body) {
  return new Promise((resolve, reject) => {
    const request = http.request({
      host: '127.0.0.1', port, path: requestPath, method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        ...headers
      }
    }, response => {
      let data = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { data += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, body: data }));
    });
    request.on('error', reject);
    request.end(body);
  });
}

test('standalone website rejects a non-loopback ORIENT_HOST with the shared local-bind policy error', async t => {
  const app = stageStandalone(t);
  let expected;
  try {
    assertLocalHttpHost('0.0.0.0');
    assert.fail('shared local-bind policy did not reject 0.0.0.0');
  } catch (error) {
    if (error.code === 'ERR_ASSERTION') throw error;
    expected = error;
  }
  const result = await runStandaloneUntilEvent(app.root, { ...app.env, ORIENT_HOST: '0.0.0.0' });
  assert.equal(result.kind, 'exit',
    result.kind === 'started'
      ? 'standalone website accepted ORIENT_HOST=0.0.0.0 and started listening'
      : 'standalone website did not reject ORIENT_HOST=0.0.0.0 (' + result.kind + ')\n' + result.stderr);
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, new RegExp(escapeRegExp(expected.code)));
  assert.match(result.stderr, new RegExp(escapeRegExp(expected.message)));
});

test('standalone website rejects DNS-rebinding Host and Origin while loopback origins still pass', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-standalone-origin-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const instance = createOwnerServer({ dataDir, bootstrapPassword: BOOTSTRAP, log: () => {} });
  await new Promise((resolve, reject) => {
    instance.server.once('error', reject);
    instance.server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise(resolve => {
    if (!instance.server.listening) return resolve();
    instance.server.close(resolve);
  }));
  const port = instance.server.address().port;
  const body = JSON.stringify({ username: 'Admin', password: 'not-the-right-password' });

  const reboundHost = 'rebinding.example:' + port;
  const rebound = await postRaw(port, '/api/owner/login', {
    Host: reboundHost, Origin: 'http://' + reboundHost
  }, body);
  assert.equal(rebound.status, 403, 'a matching non-loopback Host and Origin must be rejected');
  assert.equal(JSON.parse(rebound.body).error, 'Request origin rejected');

  for (const host of ['127.0.0.1:' + port, 'localhost:' + port, '[::1]:' + port]) {
    const loopback = await postRaw(port, '/api/owner/login', {
      Host: host, Origin: 'http://' + host
    }, body);
    assert.equal(loopback.status, 401, host + ' loopback origin must still reach credential validation');
  }
});

test('standalone website still starts normally with a loopback ORIENT_HOST', async t => {
  const app = stageStandalone(t);
  const result = await runStandaloneUntilEvent(app.root, { ...app.env, ORIENT_HOST: '127.0.0.1' });
  assert.equal(result.kind, 'started',
    'loopback ORIENT_HOST must still start the standalone website (' + result.kind + ')\n' +
    result.stderr + result.stdout);
  assert.match(result.stdout, /running at http:\/\/127\.0\.0\.1:/);
});
