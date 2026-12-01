'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const createServer = require('../../src/interfaces/http/server');
const OwnerAuthService = require('../../src/core/security/owner-auth-service');
const ProviderCatalog = require('../../src/core/model/provider-catalog');
const ProviderConsentPolicy = require('../../src/core/model/provider-consent-policy');
const ModelRouter = require('../../src/core/model/model-router');
const ExternalProviderAdapter = require('../../src/infrastructure/model/external-provider.adapter');
const TransientCredentialVault = require('../../src/infrastructure/security/transient-credential-vault');
const createProviderRoutes = require('../../src/interfaces/http/routes/provider.routes');
const PlannerService = require('../../src/application/planner/planner.service');

const PASSWORD = 'provider-boundary-owner-password-2026';

test('owner provider routes require CSRF, reject extra key fields, gate fetch on consent and key, and fail closed after vault shutdown', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-provider-route-'));
  const modelFilePath = path.join(root, 'agent', 'provider-models.json');
  const catalog = ProviderCatalog;
  const records = [];
  const repository = {
    read: () => records.map(record => ({ ...record })),
    write: next => { records.splice(0, records.length, ...next.map(record => ({ ...record }))); }
  };
  const consentPolicy = new ProviderConsentPolicy({ repository });
  const vault = new TransientCredentialVault({ allowedProviderIds: catalog.list().map(provider => provider.id) });
  let fetchCalls = 0;
  let sentModels = [];
  const modelStore = new createProviderRoutes.ProviderModelStore({ filePath: modelFilePath, catalog: catalog.list() });
  const adapter = new ExternalProviderAdapter({
    provider: catalog.get('openai'),
    credentialVault: vault,
    modelStore,
    fetchImpl: async (_url, options) => {
      fetchCalls += 1;
      sentModels.push(JSON.parse(options.body).model);
      return new Response(JSON.stringify({ choices: [{ message: { content: 'external answer' } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
  });
  const router = new ModelRouter({
    providers: [adapter],
    policy: () => true,
    consentGate: consentPolicy
  });
  const providerRoutes = createProviderRoutes({
    catalog, consentPolicy, credentialVault: vault, modelRouter: router, modelFilePath, modelStore
  });
  const ownerAuth = new OwnerAuthService({ password: PASSWORD });
  const server = createServer({
    memoryRoutes: { home() {}, add() {}, delete() {} },
    agentRoutes: {},
    ownerAuth,
    providerRoutes
  });

  t.after(async () => {
    if (server.listening) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    fs.rmSync(root, { recursive: true, force: true });
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const login = await fetch(origin + '/owner/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', Origin: origin },
    body: JSON.stringify({ password: PASSWORD })
  });
  assert.equal(login.status, 200);
  const session = await login.json();
  const cookie = login.headers.get('set-cookie').split(';')[0];

  const unauthenticated = await fetch(origin + '/owner/providers');
  assert.equal(unauthenticated.status, 401);

  const initial = await fetch(origin + '/owner/providers', { headers: { Cookie: cookie } });
  assert.equal(initial.status, 200);
  const initialPayload = await initial.json();
  assert.deepEqual(Object.keys(initialPayload.providers[0]).sort(),
    ['consentGranted', 'hasKey', 'model', 'origin', 'providerId'].sort());
  assert.equal(initialPayload.providers.find(item => item.providerId === 'openai').hasKey, false);

  const noCsrf = await fetch(origin + '/owner/providers/openai/consent', {
    method: 'PUT',
    headers: { 'content-type': 'application/json', Origin: origin, Cookie: cookie },
    body: '{}'
  });
  assert.equal(noCsrf.status, 403);

  await assert.rejects(() => router.complete({ messages: [{ role: 'user', content: 'goal' }] }),
    error => error.code === 'MODEL_PROVIDER_CONSENT_REQUIRED');
  assert.equal(fetchCalls, 0);

  await assert.rejects(() => router.complete({ messages: [{ role: 'user', content: 'goal' }] }),
    error => error.code === 'MODEL_PROVIDER_CONSENT_REQUIRED');
  assert.equal(fetchCalls, 0);

  const grant = await fetch(origin + '/owner/providers/openai/consent', {
    method: 'PUT',
    headers: {
      'content-type': 'application/json', Origin: origin, Cookie: cookie,
      'X-ORIENT-CSRF': session.csrfToken
    },
    body: '{}'
  });
  assert.equal(grant.status, 200);

  const messages = [{ role: 'system', content: 'system' }, { role: 'user', content: 'goal' }];
  await assert.rejects(() => router.complete({ messages }), error =>
    error.code === 'MODEL_PROVIDER_CREDENTIAL_MISSING');
  assert.equal(fetchCalls, 0);

  const extraField = await fetch(origin + '/owner/providers/openai/key', {
    method: 'PUT',
    headers: {
      'content-type': 'application/json', Origin: origin, Cookie: cookie,
      'X-ORIENT-CSRF': session.csrfToken
    },
    body: JSON.stringify({ key: 'TEST-SECRET-NOT-REAL', extra: 'reject-me' })
  });
  assert.equal(extraField.status, 400);
  assert.equal(vault.hasSecret('openai'), false);

  const saveKey = await fetch(origin + '/owner/providers/openai/key', {
    method: 'PUT',
    headers: {
      'content-type': 'application/json', Origin: origin, Cookie: cookie,
      'X-ORIENT-CSRF': session.csrfToken
    },
    body: JSON.stringify({ key: 'TEST-SECRET-NOT-REAL' })
  });
  assert.equal(saveKey.status, 200);
  const completed = await router.complete({ messages });
  assert.equal(completed.text, 'external answer');
  assert.equal(fetchCalls, 1);
  assert.equal(sentModels[0], catalog.get('openai').defaultModel);
  assert.equal(sentModels[0], catalog.get('openai').defaultModel);

  const revoke = await fetch(origin + '/owner/providers/openai/consent', {
    method: 'DELETE',
    headers: { Origin: origin, Cookie: cookie, 'X-ORIENT-CSRF': session.csrfToken }
  });
  assert.equal(revoke.status, 200);
  await assert.rejects(() => router.complete({ messages }), error =>
    error.code === 'MODEL_PROVIDER_CONSENT_REQUIRED');
  assert.equal(fetchCalls, 1);

  const regrant = await fetch(origin + '/owner/providers/openai/consent', {
    method: 'PUT',
    headers: {
      'content-type': 'application/json', Origin: origin, Cookie: cookie,
      'X-ORIENT-CSRF': session.csrfToken
    },
    body: '{}'
  });
  assert.equal(regrant.status, 200);

  const invalidModel = await fetch(origin + '/owner/providers/openai/model', {
    method: 'PUT',
    headers: {
      'content-type': 'application/json', Origin: origin, Cookie: cookie,
      'X-ORIENT-CSRF': session.csrfToken
    },
    body: JSON.stringify({ model: ' model-with-space ' })
  });
  assert.equal(invalidModel.status, 400);

  const saveModel = await fetch(origin + '/owner/providers/openai/model', {
    method: 'PUT',
    headers: {
      'content-type': 'application/json', Origin: origin, Cookie: cookie,
      'X-ORIENT-CSRF': session.csrfToken
    },
    body: JSON.stringify({ model: 'custom-model-v1' })
  });
  assert.equal(saveModel.status, 200);
  await router.complete({ messages, model: 'caller-forged-model' });
  assert.equal(sentModels[1], 'custom-model-v1');
  assert.notEqual(sentModels[1], 'caller-forged-model');
  assert.equal(fs.statSync(modelFilePath).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(modelFilePath)).mode & 0o777, 0o700);

  const deleteKey = await fetch(origin + '/owner/providers/openai/key', {
    method: 'DELETE',
    headers: { Origin: origin, Cookie: cookie, 'X-ORIENT-CSRF': session.csrfToken }
  });
  assert.equal(deleteKey.status, 200);
  await assert.rejects(() => router.complete({ messages }), error =>
    error.code === 'MODEL_PROVIDER_CREDENTIAL_MISSING');
  assert.equal(fetchCalls, 1);

  vault.clear();
  const closed = await fetch(origin + '/owner/providers', { headers: { Cookie: cookie } });
  assert.equal(closed.status, 503);
  const closedKeyWrite = await fetch(origin + '/owner/providers/openai/key', {
    method: 'PUT',
    headers: {
      'content-type': 'application/json', Origin: origin, Cookie: cookie,
      'X-ORIENT-CSRF': session.csrfToken
    },
    body: JSON.stringify({ key: 'TEST-SECRET-NOT-REAL' })
  });
  assert.equal(closedKeyWrite.status, 503);
});

test('planner falls back to deterministic local rules after an external upstream failure', async () => {
  const records = [];
  const repository = { read: () => records, write: value => { records.splice(0, records.length, ...value); } };
  const consentPolicy = new ProviderConsentPolicy({ repository });
  const vault = new TransientCredentialVault({ allowedProviderIds: ['openai'] });
  vault.setSecret('openai', 'TEST-SECRET-NOT-REAL');
  consentPolicy.grant(ProviderCatalog.get('openai'));
  const adapter = new ExternalProviderAdapter({
    provider: ProviderCatalog.get('openai'),
    credentialVault: vault,
    fetchImpl: async () => { throw new TypeError('UPSTREAM_PRIVATE_SENTINEL'); }
  });
  const router = new ModelRouter({ providers: [adapter], policy: () => true, consentGate: consentPolicy });
  const events = [];
  const planner = new PlannerService();
  const plan = await planner.plan('اعرض ملفات المشروع', {
    modelRouter: router,
    context: { record: (type, data) => events.push({ type, data }) }
  });
  assert.ok(plan && Array.isArray(plan.steps));
  assert.ok(events.some(event => event.type === 'model.planning.fallback' &&
    event.data.code === 'MODEL_PROVIDER_UPSTREAM_FAILED'));
  assert.equal(JSON.stringify(events).includes('UPSTREAM_PRIVATE_SENTINEL'), false);
  vault.clear();
});


test('app.js production provider composition shares one validated model store across adapters and owner routes', () => {
  const appSource = fs.readFileSync(path.join(__dirname, '../../app.js'), 'utf8');
  assert.match(appSource, /modelStore:\s*providerModelStore/);
  assert.match(appSource, /modelStore:\s*providerModelStore\s*\n\}\);/);
  assert.match(appSource, /credentialVault\s*\n\s*\}\);/);
});

test('app.js production provider composition shares one validated model store across adapters and owner routes', () => {
  const appSource = fs.readFileSync(path.join(__dirname, '../../app.js'), 'utf8');
  assert.match(appSource, /modelStore:\s*providerModelStore/);
  assert.match(appSource, /modelStore:\s*providerModelStore\s*\n\}\);/);
  assert.match(appSource, /credentialVault\s*\n\s*\}\);/);
});

test('provider model file rejects unknown keys and invalid values and falls back to catalog defaults', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-provider-models-'));
  const filePath = path.join(root, 'agent', 'provider-models.json');
  const Store = createProviderRoutes.ProviderModelStore;
  const store = new Store({ filePath, catalog: ProviderCatalog.list() });
  const fallback = ProviderCatalog.get('openai').defaultModel;
  try {
    for (const invalid of [' model ', 17, 'x'.repeat(129), 'bad\u0001model']) {
      fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(filePath, JSON.stringify({ openai: invalid }), { mode: 0o600 });
      assert.equal(store.read().openai, fallback);
    }
    fs.writeFileSync(filePath, JSON.stringify({ unknown: 'model-v1' }), { mode: 0o600 });
    assert.equal(store.read().openai, fallback);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
