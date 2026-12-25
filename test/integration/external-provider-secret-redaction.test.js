'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const ProviderCatalog = require('../../src/core/model/provider-catalog');
const ProviderConsentPolicy = require('../../src/core/model/provider-consent-policy');
const ModelRouter = require('../../src/core/model/model-router');
const ExternalProviderAdapter = require('../../src/infrastructure/model/external-provider.adapter');
const TransientCredentialVault = require('../../src/infrastructure/security/transient-credential-vault');
const { testExecutionOptions } = require('../helpers/execution-principal');
const AgentService = require('../../src/application/agent/agent.service');

function createFailingRouter() {
  const records = [];
  const repository = {
    read: () => records.map(record => ({ ...record })),
    write: value => { records.splice(0, records.length, ...value.map(record => ({ ...record }))); }
  };
  const consentPolicy = new ProviderConsentPolicy({ repository });
  consentPolicy.grant(ProviderCatalog.get('openai'));
  const vault = new TransientCredentialVault({ allowedProviderIds: ['openai'] });
  vault.setSecret('openai', 'TEST-SECRET-NOT-REAL');
  let fetchCalls = 0;
  const adapter = new ExternalProviderAdapter({
    provider: ProviderCatalog.get('openai'),
    credentialVault: vault,
    fetchImpl: async () => {
      fetchCalls += 1;
      throw new TypeError('UPSTREAM_SECRET_SENTINEL');
    }
  });
  const router = new ModelRouter({ providers: [adapter], policy: () => true, consentGate: consentPolicy });
  return { router, vault, get fetchCalls() { return fetchCalls; } };
}

test('adapter error contains no upstream message, model name, or credential', async () => {
  const fixture = createFailingRouter();
  await assert.rejects(() => fixture.router.complete({
    messages: [{ role: 'system', content: 'system' }, { role: 'user', content: 'goal' }]
  }), error => error.code === 'MODEL_PROVIDER_UPSTREAM_FAILED' &&
    !error.message.includes('UPSTREAM_SECRET_SENTINEL') &&
    !error.message.includes('gpt-5.6-sol') &&
    !error.message.includes('TEST-SECRET-NOT-REAL'));
  assert.equal(fixture.fetchCalls, 1);
  fixture.vault.clear();
});

test('final answer writer persists unavailable after upstream failure without leaking provider details', async () => {
  const fixture = createFailingRouter();
  const records = new Map();
  const idempotency = {
    async findByKey(key) { return records.get(key) || null; },
    async begin(args) {
      const record = { ...args, key: args.operationId, status: 'running', result: null };
      records.set(args.operationId, record);
      return { created: true, key: args.operationId, record };
    },
    async complete(key, result) {
      const record = [...records.values()].find(item => item.key === key);
      record.status = 'completed';
      record.result = result;
      return record;
    }
  };
  const execution = {
    executionId: 'task-secret-redaction',
    tenantId: 'tenant-a',
    userId: 'owner',
    status: 'completed',
    input: 'Summarize this task',
    result: { summary: 'safe execution evidence' }
  };
  const runtime = {
    tenantId: 'tenant-a',
    userId: 'owner',
    persistence: {
      idempotency,
      executions: { async findById() { return execution; } }
    },
    async getExecutionStatus() { return { executionId: execution.executionId, status: 'completed' }; },
    agentOrchestrator: { async completeModel(request) { return fixture.router.complete(request); } }
  };
  const service = new AgentService(runtime);
  const answer = await service.getFinalAnswer(execution.executionId, testExecutionOptions(runtime));
  assert.deepEqual(answer, { text: null, status: 'unavailable' });
  assert.equal(JSON.stringify(answer).includes('UPSTREAM_SECRET_SENTINEL'), false);
  assert.equal(JSON.stringify(answer).includes('TEST-SECRET-NOT-REAL'), false);
  assert.equal(JSON.stringify([...records.values()]).includes('UPSTREAM_SECRET_SENTINEL'), false);
  assert.equal(fixture.fetchCalls, 1);
  fixture.vault.clear();
});

test('production owner HTTP provider failure leaves no sentinel in responses, logs, audits or persisted data', async t => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const net = require('node:net');
  const { once } = require('node:events');
  const { spawnSync } = require('node:child_process');
  const sourceRoot = path.resolve(__dirname, '../..');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-provider-redaction-'));
  const sentinels = ['TEST-SECRET-NOT-REAL', 'UPSTREAM_SECRET_SENTINEL'];

  function scanPersisted(root, sentinels) {
    const fs = require('node:fs');
    const path = require('node:path');
    const assert = require('node:assert/strict');
    const files = [];
    function walk(directory) {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const file = path.join(directory, entry.name);
        if (entry.isDirectory()) walk(file);
        else if (entry.isFile()) files.push(file);
        else assert.fail('unexpected non-regular persisted entry: ' + entry.name);
      }
    }
    walk(path.join(root, 'data'));
    walk(path.join(root, '.orient-data'));
    files.push(path.join(root, 'orient.log'));
    for (const required of ['provider-consent.json', 'access-audit.jsonl', 'events.json', 'executions.json', 'orient.log']) {
      assert.ok(files.some(file => path.basename(file) === required && fs.statSync(file).size > 0), required + ' was not exercised');
    }
    for (const file of files) {
      const bytes = fs.readFileSync(file);
      for (const sentinel of sentinels) {
        assert.equal(bytes.includes(Buffer.from(sentinel)), false, path.relative(root, file) + ' leaked a sentinel');
      }
    }
    return files.length;
  }
  try {
    fs.cpSync(sourceRoot, root, {
      recursive: true,
      filter(source) {
        const relative = path.relative(sourceRoot, source);
        if (!relative) return true;
        const top = relative.split(path.sep)[0];
        return !['.git', 'node_modules', 'data', '.orient-data', 'coverage', '.next', 'orient.log'].includes(top) &&
          !top.startsWith('.env');
      }
    });
    const modules = path.join(sourceRoot, 'node_modules');
    if (fs.existsSync(modules)) fs.symlinkSync(modules, path.join(root, 'node_modules'), 'junction');
    const probe = net.createServer();
    probe.listen(0, '127.0.0.1');
    await once(probe, 'listening');
    const port = probe.address().port;
    await new Promise((resolve, reject) => probe.close(error => error ? reject(error) : resolve()));
    const script = `
      const assert = require('node:assert/strict');
      const { once } = require('node:events');
      const nativeFetch = global.fetch;
      const providerKey = 'TEST-SECRET-NOT-REAL';
      const upstreamText = 'UPSTREAM_SECRET_SENTINEL';
      const origin = 'http://127.0.0.1:' + process.env.PORT;
      const calls = [];
      const attempts = [];
      const scanPersisted = ${scanPersisted.toString()};
      global.fetch = async (input, options = {}) => {
        const url = new URL(String(input));
        if (url.origin === origin) return nativeFetch(input, options);
        attempts.push(url.href);
        assert.equal(url.href, 'https://api.openai.com/v1/chat/completions');
        assert.equal(options.method, 'POST');
        assert.equal(options.headers.authorization, 'Bearer ' + providerKey);
        const body = JSON.parse(options.body);
        calls.push(body.messages);
        throw new TypeError(upstreamText + ' ' + providerKey);
      };
      const app = require('./app.js');
      async function call(route, options = {}) {
        const response = await fetch(origin + route, options);
        const raw = await response.text();
        for (const surface of [raw, JSON.stringify([...response.headers])]) {
          assert.equal(surface.includes(providerKey) || surface.includes(upstreamText), false, 'response leaked a synthetic sentinel');
        }
        assert.ok(response.headers.get('content-type')?.includes('application/json'), route + ' non-JSON HTTP ' + response.status);
        return { response, body: JSON.parse(raw) };
      }
      (async () => {
        await once(app.server, 'listening');
        const login = await call('/api/owner/login', {
          method: 'POST', headers: { 'content-type': 'application/json', Origin: origin },
          body: JSON.stringify({ username: 'Admin', password: 'temporary-bootstrap-fixture' })
        });
        assert.equal(login.response.status, 200);
        const rotation = await call('/api/owner/password', {
          method: 'POST',
          headers: { 'content-type': 'application/json', Origin: origin,
            Cookie: login.response.headers.get('set-cookie').split(';')[0],
            'X-ORIENT-CSRF': login.body.csrfToken },
          body: JSON.stringify({ password: 'permanent-fixture-password', confirmPassword: 'permanent-fixture-password' })
        });
        assert.equal(rotation.response.status, 200);
        const headers = { 'content-type': 'application/json', Origin: origin,
          Cookie: rotation.response.headers.get('set-cookie').split(';')[0],
          'X-ORIENT-CSRF': rotation.body.csrfToken };
        const grant = await call('/owner/providers/openai/consent', { method: 'PUT', headers, body: '{}' });
        assert.equal(grant.response.status, 200);
        const key = await call('/owner/providers/openai/key', {
          method: 'PUT', headers, body: JSON.stringify({ key: providerKey })
        });
        assert.equal(key.response.status, 200);
        const status = await call('/owner/providers', { headers });
        assert.equal(status.response.status, 200);
        assert.equal(status.body.providers.find(provider => provider.providerId === 'openai').hasKey, true);
        const task = await call('/owner/chat', {
          method: 'POST', headers: { ...headers, 'Idempotency-Key': 'provider-redaction-task' },
          body: JSON.stringify({ message: 'افحص المشروع من خلال Runtime' })
        });
        assert.equal(task.response.status, 201);
        assert.equal(task.body.task.status, 'completed');
        const answer = await call('/owner/chat/' + task.body.task.id + '/response', { headers });
        assert.equal(answer.response.status, 200);
        assert.equal(answer.body.assistant.status, 'unavailable');
        assert.equal(answer.body.assistant.text, null);
        const payloads = calls.map(messages => JSON.parse(messages.find(message => message.role === 'user').content));
        assert.equal(payloads.filter(payload => typeof payload.goal === 'string').length, 1, 'one planner attempt');
        assert.equal(payloads.filter(payload => typeof payload.originalRequest === 'string' &&
          payload.executionStatus === 'completed' && typeof payload.executionEvidence === 'string').length, 1, 'one final-answer attempt');
        await assert.rejects(() => app.modelRouter.complete({
          requiredCapabilities: ['chat'], messages: [{ role: 'user', content: 'direct error surface' }]
        }), error => error.code === 'MODEL_PROVIDER_UPSTREAM_FAILED' &&
          ![providerKey, upstreamText].some(sentinel => String(error.stack || error.message).includes(sentinel)));
        assert.equal(calls.length, 3, 'three distinct requests; no retry');
        assert.deepEqual(attempts, Array(3).fill('https://api.openai.com/v1/chat/completions'));
        assert.equal(app.credentialVault.hasSecret('openai'), true);
        const examined = scanPersisted(process.cwd(), [providerKey, upstreamText]);
        console.log('provider-redaction: three fake requests, files before shutdown=' + examined);
        process.kill(process.pid, 'SIGTERM');
      })().catch(error => { console.error(error); process.exit(2); });
    `;
    const child = spawnSync(process.execPath, ['-e', script], {
      cwd: root,
      timeout: 90000,
      maxBuffer: 2 * 1024 * 1024,
      env: {
        ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('ORIENT_'))),
        NODE_ENV: 'test',
        ORIENT_DATA_DIR: path.join(root, '.orient-data'),
        ORIENT_TEST_COMPOSITION: '1',
        ORIENT_OWNER_BOOTSTRAP_PASSWORD: 'temporary-bootstrap-fixture',
        ORIENT_OWNER_EMAIL: 'integration@orient.invalid',
        ORIENT_PERSISTENCE: 'json',
        ORIENT_PERSISTENCE_PROFILE: 'local',
        ORIENT_PERSISTENCE_CAPABILITIES: 'approval.durable',
        ORIENT_DATABASE_URL: '',
        DATABASE_URL: '',
        ORIENT_MODEL_PROVIDER: 'none',
        ORIENT_ALLOW_UNSANDBOXED: '',
        HOST: '127.0.0.1',
        PORT: String(port),
        ORIENT_SHUTDOWN_GRACE_MS: '15000'
      }
    });
    for (const stream of [child.stdout, child.stderr]) {
      assert.ok(Buffer.isBuffer(stream));
      for (const sentinel of sentinels) assert.equal(stream.includes(Buffer.from(sentinel)), false, 'child output leaked a sentinel');
    }
    assert.equal(child.error, undefined, 'production composition child failed to run');
    assert.equal(child.status, 0, child.stderr.toString('utf8'));
    assert.match(child.stdout.toString('utf8'), /provider-redaction: three fake requests, files before shutdown=[1-9][0-9]*/);
    const afterShutdown = scanPersisted(root, sentinels);
    t.diagnostic(child.stdout.toString('utf8').match(/provider-redaction: three fake requests, files before shutdown=[1-9][0-9]*/)[0] + ', files after shutdown=' + afterShutdown);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
