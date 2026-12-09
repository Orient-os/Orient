const test = require('node:test');
const assert = require('node:assert/strict');
const ModelRouter = require('../../../../src/core/model/model-router');

function provider(id, locality = 'remote', endpoint = 'https://models.example.test/v1') {
  let calls = 0;
  return {
    id, locality, endpoint, capabilities: ['chat'], costClass: 'free',
    get calls() { return calls; },
    async complete() { calls += 1; return { providerId: id, text: 'ok' }; }
  };
}

test('router requires an explicit consent gate', () => {
  assert.throws(() => new ModelRouter({ providers: [provider('remote')] }),
    error => error.code === 'MODEL_CONSENT_GATE_REQUIRED');
});

test('remote provider without consent is rejected before complete with sanitized error', async () => {
  const remote = provider('provider-a');
  const router = new ModelRouter({ providers: [remote], consentGate: () => false });
  await assert.rejects(() => router.complete({ prompt: 'sensitive request body' }), error =>
    error.code === 'MODEL_PROVIDER_CONSENT_REQUIRED' &&
    !error.message.includes('sensitive request body') && !error.message.includes(remote.endpoint));
  assert.equal(remote.calls, 0);
});

test('matching consent allows remote provider', async () => {
  const remote = provider('provider-a');
  const router = new ModelRouter({ providers: [remote], consentGate: () => true });
  assert.equal((await router.complete({})).providerId, 'provider-a');
  assert.equal(remote.calls, 1);
});

test('consent is checked during route and immediately before provider invocation', async () => {
  const remote = provider('provider-a');
  let checks = 0;
  const router = new ModelRouter({ providers: [remote], consentGate: () => ++checks === 1 });
  await assert.rejects(() => router.complete({ prompt: 'hidden' }),
    error => error.code === 'MODEL_PROVIDER_CONSENT_REQUIRED');
  assert.equal(checks, 2);
  assert.equal(remote.calls, 0);
});

test('providerFor exposes only a guarded facade and cannot bypass consent', async () => {
  const remote = provider('provider-a');
  const router = new ModelRouter({ providers: [remote], consentGate: () => false });
  assert.equal(router.providers, undefined);
  const exposed = router.providerFor('provider-a');
  assert.equal(Object.hasOwn(exposed, 'endpoint'), false);
  await assert.rejects(() => exposed.complete({ prompt: 'hidden' }),
    error => error.code === 'MODEL_PROVIDER_CONSENT_REQUIRED' && !error.message.includes(remote.endpoint));
  assert.equal(remote.calls, 0);
});

test('local provider bypasses consent without bypassing router construction requirements', async () => {
  const local = provider('ollama', 'local');
  const router = new ModelRouter({ providers: [local], consentGate: () => false });
  assert.equal((await router.complete({ requiredCapabilities: ['chat'] })).providerId, 'ollama');
  assert.equal(local.calls, 1);
});

test('consent gate and routing policy are private and cannot be replaced', async () => {
  const remote = provider('provider-a');
  const router = new ModelRouter({
    providers: [remote],
    consentGate: () => false,
    policy: () => true
  });

  assert.equal(Object.hasOwn(router, 'consentGate'), false);
  assert.equal(Object.hasOwn(router, 'policy'), false);
  assert.equal(Reflect.set(router, 'consentGate', () => true), false);
  assert.equal(Reflect.set(router, 'policy', () => true), false);
  await assert.rejects(() => router.complete({}),
    error => error.code === 'MODEL_PROVIDER_CONSENT_REQUIRED');
  assert.equal(remote.calls, 0);
});

test('revocation affects new calls but does not cancel an in-flight call', async () => {
  let allowed = true;
  let release;
  const started = new Promise(resolve => { release = resolve; });
  const remote = provider('provider-a');
  remote.complete = async () => { release(); await new Promise(resolve => setImmediate(resolve)); return { text: 'finished' }; };
  const router = new ModelRouter({ providers: [remote], consentGate: () => allowed });
  const pending = router.complete({});
  await started;
  allowed = false;
  await assert.rejects(() => router.complete({}), error => error.code === 'MODEL_PROVIDER_CONSENT_REQUIRED');
  assert.equal((await pending).text, 'finished');
});


test('approved remote provider without a key is skipped in favor of an approved provider with a key', () => {
  const missingKey = provider('remote-no-key');
  missingKey.available = () => false;
  const ready = provider('remote-with-key');
  ready.available = () => true;
  const router = new ModelRouter({
    providers: [missingKey, ready],
    consentGate: () => true
  });
  assert.equal(router.route({ requiredCapabilities: ['chat'] }).providerId, 'remote-with-key');
});

test('router fails with a fixed credential code and never invokes fetch when no remote key is available', async () => {
  const remote = provider('remote-no-key');
  remote.available = () => false;
  const router = new ModelRouter({ providers: [remote], consentGate: () => true });
  await assert.rejects(() => router.complete({ requiredCapabilities: ['chat'] }), error =>
    error.code === 'MODEL_PROVIDER_CREDENTIAL_MISSING' &&
    !error.message.includes('remote-no-key'));
  assert.equal(remote.calls, 0);
});

test('a capable registered local provider always wins unless remote locality is explicitly requested', () => {
  const local = provider('ollama', 'local');
  local.capabilities = ['chat'];
  local.costClass = 'unknown';
  const remote = provider('remote', 'remote');
  remote.capabilities = ['chat', 'text-generation', 'tools'];
  remote.costClass = 'free';
  remote.available = () => true;
  const router = new ModelRouter({ providers: [remote, local], consentGate: () => true });
  assert.equal(router.route({ requiredCapabilities: ['chat'] }).providerId, 'ollama');
  assert.equal(router.route({ requiredCapabilities: ['chat'], preferredLocality: 'remote' }).providerId, 'remote');
});

test('a registered but failing local provider does not fall through to a remote provider', async () => {
  const local = provider('ollama', 'local');
  local.complete = async () => {
    throw Object.assign(new Error('local provider unavailable'), { code: 'OLLAMA_OFFLINE' });
  };
  const remote = provider('remote', 'remote');
  remote.available = () => true;
  const router = new ModelRouter({ providers: [local, remote], consentGate: () => true });
  await assert.rejects(() => router.complete({ requiredCapabilities: ['chat'] }),
    error => error.code === 'OLLAMA_OFFLINE');
  assert.equal(remote.calls, 0);
});


test('router streaming enforces consent and credential availability before provider invocation', async () => {
  const deniedProvider = provider('denied-provider');
  deniedProvider.completeStream = async function* () { yield { type: 'delta', text: 'unsafe' }; };
  const denied = new ModelRouter({ providers: [deniedProvider], consentGate: () => false });
  await assert.rejects(async () => { for await (const _ of denied.completeStream({})) {} },
    error => error.code === 'MODEL_PROVIDER_CONSENT_REQUIRED');
  assert.equal(deniedProvider.calls, 0);

  const noKey = provider('no-key');
  noKey.available = () => false;
  noKey.completeStream = async function* () { yield { type: 'delta', text: 'unsafe' }; };
  const missing = new ModelRouter({ providers: [noKey], consentGate: () => true });
  await assert.rejects(async () => { for await (const _ of missing.completeStream({})) {} },
    error => error.code === 'MODEL_PROVIDER_CREDENTIAL_MISSING');
});

test('router streams only delta and done items from the selected provider', async () => {
  const remote = provider('stream-provider');
  remote.completeStream = async function* () {
    yield { type: 'delta', text: 'a' };
    yield { type: 'delta', text: 'b' };
    yield { type: 'done' };
  };
  const router = new ModelRouter({ providers: [remote], consentGate: () => true });
  const items = [];
  for await (const item of router.completeStream({})) items.push(item);
  assert.deepEqual(items, [
    { type: 'delta', text: 'a' },
    { type: 'delta', text: 'b' },
    { type: 'done' }
  ]);
});
