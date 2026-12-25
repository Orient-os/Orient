'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { execFileSync } = require('node:child_process');
const { once } = require('node:events');
const shutdownInOrder = require('../../src/core/runtime/shutdown-in-order');
const createProductionShutdownStages = require('../../src/core/runtime/production-shutdown-stages');
const OrientRuntime = require('../../src/core/runtime/orient-runtime');
const TransientCredentialVault = require('../../src/infrastructure/security/transient-credential-vault');

test('production shutdown composition drains each stage in the required order', async () => {
  const order = [];
  const server = {
    close(callback) {
      order.push('http-ingress');
      callback(null);
    }
  };
  const stages = createProductionShutdownStages({
    server,
    eventStoreSubscriber: {
      async stop() { order.push('observations'); }
    },
    stopWorkers: async () => { order.push('workers'); },
    runtime: {
      async shutdown(options) {
        assert.deepEqual(options, { cancelQueued: false });
        order.push('runtime');
      }
    },
    persistenceRuntime: {
      async close() { order.push('persistence'); }
    }
  });

  const failures = await shutdownInOrder(stages);
  assert.deepEqual(failures, []);
  assert.deepEqual(order, [
    'http-ingress',
    'observations',
    'workers',
    'runtime',
    'persistence'
  ]);
});

test('production shutdown composition never stops Runtime or persistence when ingress close fails', async () => {
  const order = [];
  const logged = [];
  const stages = createProductionShutdownStages({
    server: {
      close(callback) {
        order.push('http-ingress');
        callback(new Error('ingress close failed'));
      }
    },
    eventStoreSubscriber: {
      async stop() { order.push('observations'); }
    },
    stopWorkers: async () => { order.push('workers'); },
    runtime: {
      async shutdown() { order.push('runtime'); }
    },
    persistenceRuntime: {
      async close() { order.push('persistence'); }
    },
    logger: {
      error(message, details) { logged.push({ message, details }); }
    }
  });

  const failures = await shutdownInOrder(stages);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].stage, 'http-ingress');
  assert.deepEqual(order, ['http-ingress']);
  assert.equal(logged.length, 1);
  assert.equal(logged[0].details.stage, 'http-ingress');
});

test('production shutdown composition allows a missing persistence close hook', async () => {
  const order = [];
  const stages = createProductionShutdownStages({
    server: {
      close(callback) {
        order.push('http-ingress');
        callback(null);
      }
    },
    eventStoreSubscriber: {
      async stop() { order.push('observations'); }
    },
    runtime: {
      async shutdown() { order.push('runtime'); }
    }
  });

  await shutdownInOrder(stages);
  assert.deepEqual(order, ['http-ingress', 'observations', 'runtime']);
});


test('production shutdown clears provider credentials through the actual Runtime lifecycle', async () => {
  const vault = new TransientCredentialVault({ allowedProviderIds: ['openai'] });
  vault.setSecret('openai', 'TEST-SECRET-NOT-REAL');
  const runtime = new OrientRuntime({
    toolRegistry: {},
    agentOrchestrator: {},
    credentialVault: vault
  });
  const stages = createProductionShutdownStages({
    server: { close(callback) { callback(null); } },
    eventStoreSubscriber: { async stop() {} },
    runtime
  });
  const failures = await shutdownInOrder(stages);
  assert.deepEqual(failures, []);
  assert.equal(vault.closed, true);
  assert.throws(() => vault.hasSecret('openai'),
    error => error.code === 'CREDENTIAL_VAULT_CLOSED');
});


test('app.js production composition blocks external fetch without consent or key, clears the key on SIGTERM and preserves consent across restart', async t => {
  const sourceRoot = path.resolve(__dirname, '../..');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-app-composition-'));
  const marker = path.join(root, 'vault-closed.txt');
  try {
    fs.cpSync(sourceRoot, root, {
      recursive: true,
      filter(source) {
        const relative = path.relative(sourceRoot, source);
        if (!relative) return true;
        const top = relative.split(path.sep)[0];
        return !['.git', 'node_modules', 'data', '.orient-data', 'coverage', '.next'].includes(top) && !top.startsWith('.env');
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
      const fs = require('node:fs');
      const { once } = require('node:events');
      let fetchCalls = 0;
      global.fetch = async () => { fetchCalls += 1; throw new Error('unexpected provider fetch'); };
      const app = require('./app.js');
      const ProviderCatalog = require('./src/core/model/provider-catalog');
      (async () => {
        await once(app.server, 'listening');
        const catalog = ProviderCatalog.list();
        assert.deepEqual(app.modelRouter.list().map(provider => provider.id).sort(), catalog.map(provider => provider.id).sort());
        assert.equal(catalog.length, 4);
        for (const provider of catalog) {
          assert.equal(app.providerConsentPolicy.authorize(provider), false);
          assert.equal(app.credentialVault.hasSecret(provider.id), false);
        }
        const request = { requiredCapabilities: ['chat'], messages: [{ role: 'user', content: 'test' }] };
        await assert.rejects(() => app.modelRouter.complete(request),
          error => error.code === 'MODEL_PROVIDER_CONSENT_REQUIRED');
        assert.equal(fetchCalls, 0);
        app.providerConsentPolicy.grant(ProviderCatalog.get('openai'));
        await assert.rejects(() => app.modelRouter.complete(request),
          error => error.code === 'MODEL_PROVIDER_CREDENTIAL_MISSING');
        assert.equal(fetchCalls, 0);
        app.credentialVault.setSecret('openai', 'TEST-SECRET-NOT-REAL');
        assert.equal(app.credentialVault.hasSecret('openai'), true);
        const shutdown = app.runtime.shutdown.bind(app.runtime);
        app.runtime.shutdown = async options => {
          const result = await shutdown(options);
          assert.equal(app.credentialVault.closed, true);
          assert.throws(() => app.credentialVault.hasSecret('openai'), error => error.code === 'CREDENTIAL_VAULT_CLOSED');
          assert.equal(fetchCalls, 0);
          fs.writeFileSync(process.env.ORIENT_TEST_SHUTDOWN_MARKER, String(app.credentialVault.closed));
          return result;
        };
        process.kill(process.pid, 'SIGTERM');
      })().catch(error => { console.error(error); process.exit(2); });
    `;
    execFileSync(process.execPath, ['-e', script], {
      cwd: root,
      timeout: 90000,
      maxBuffer: 2 * 1024 * 1024,
      env: {
        ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('ORIENT_'))),
        NODE_ENV: 'test',
        ORIENT_DATA_DIR: path.join(root, '.orient-data'),
        ORIENT_TEST_COMPOSITION: '1',
        ORIENT_TEST_SHUTDOWN_MARKER: marker,
        ORIENT_OWNER_BOOTSTRAP_PASSWORD: 'temporary-bootstrap-fixture',
        ORIENT_OWNER_EMAIL: 'integration@orient.invalid',
        ORIENT_PERSISTENCE: 'json',
        ORIENT_PERSISTENCE_PROFILE: 'local',
        ORIENT_DATABASE_URL: '',
        DATABASE_URL: '',
        ORIENT_MODEL_PROVIDER: 'none',
        ORIENT_ALLOW_UNSANDBOXED: '',
        HOST: '127.0.0.1',
        PORT: String(port),
        ORIENT_SHUTDOWN_GRACE_MS: '15000'
      }
    });
    assert.equal(fs.readFileSync(marker, 'utf8'), 'true');

    function assertNoPersistedCredential() {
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
      const consentPath = path.join(root, 'data', 'agent', 'provider-consent.json');
      assert.ok(files.includes(consentPath) && fs.statSync(consentPath).size > 0, 'consent file not exercised');
      assert.ok(files.some(file => file.startsWith(path.join(root, '.orient-data') + path.sep)), 'owner data not exercised');
      for (const file of files) {
        assert.equal(fs.readFileSync(file).includes(Buffer.from('TEST-SECRET-NOT-REAL')), false,
          path.relative(root, file) + ' persisted the synthetic credential');
      }
      return files.length;
    }
    const afterShutdown = assertNoPersistedCredential();

    const restartScript = `
      const assert = require('node:assert/strict');
      const { once } = require('node:events');
      let fetchCalls = 0;
      global.fetch = async () => { fetchCalls += 1; throw new Error('unexpected provider fetch'); };
      const app = require('./app.js');
      const ProviderCatalog = require('./src/core/model/provider-catalog');
      (async () => {
        await once(app.server, 'listening');
        const provider = ProviderCatalog.get('openai');
        assert.equal(app.providerConsentPolicy.authorize(provider), true);
        for (const entry of ProviderCatalog.list()) {
          assert.equal(app.credentialVault.hasSecret(entry.id), false);
          assert.equal(app.providerConsentPolicy.authorize(entry), entry.id === 'openai');
        }
        await assert.rejects(() => app.modelRouter.complete({
          requiredCapabilities: ['chat'], messages: [{ role: 'user', content: 'test after restart' }]
        }), error => error.code === 'MODEL_PROVIDER_CREDENTIAL_MISSING');
        assert.equal(fetchCalls, 0);
        process.kill(process.pid, 'SIGTERM');
      })().catch(error => { console.error(error); process.exit(2); });
    `;
    execFileSync(process.execPath, ['-e', restartScript], {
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
        ORIENT_DATABASE_URL: '',
        DATABASE_URL: '',
        ORIENT_MODEL_PROVIDER: 'none',
        ORIENT_ALLOW_UNSANDBOXED: '',
        HOST: '127.0.0.1',
        PORT: String(port),
        ORIENT_SHUTDOWN_GRACE_MS: '15000'
      }
    });
    const afterRestartShutdown = assertNoPersistedCredential();
    t.diagnostic('provider-restart: zero sentinel files; checked after shutdown=' + afterShutdown +
      ', checked after restart shutdown=' + afterRestartShutdown);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
