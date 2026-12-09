'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const ProviderCatalog = require('../../../src/core/model/provider-catalog');
const ExternalProviderAdapter = require('../../../src/infrastructure/model/external-provider.adapter');
const TransientCredentialVault = require('../../../src/infrastructure/security/transient-credential-vault');

function streamResponse(text, status = 200) {
  const bytes = new TextEncoder().encode(text);
  return {
    status,
    headers: { get: () => String(bytes.byteLength) },
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      }
    }),
    json() {
      throw new Error('response.json must not be used');
    }
  };
}

function setup(fetchImpl, options = {}) {
  const vault = new TransientCredentialVault({ allowedProviderIds: ['openai'] });
  vault.setSecret('openai', 'TEST-SECRET-NOT-REAL');
  const adapter = new ExternalProviderAdapter({
    provider: ProviderCatalog.get('openai'),
    credentialVault: vault,
    fetchImpl,
    ...options
  });
  return { vault, adapter };
}

test('adapter sends only model and messages and reads a bounded stream', async () => {
  let captured;
  let jsonCalled = false;
  const { adapter } = setup(async (url, options) => {
    captured = { url, options };
    const response = streamResponse(JSON.stringify({ choices: [{ message: { content: 'safe answer' } }] }));
    response.json = () => { jsonCalled = true; throw new Error('must not parse via json'); };
    return response;
  });

  const result = await adapter.complete({
    model: 'caller-forged-model',
    messages: [{ role: 'system', content: 'system prompt' }, { role: 'user', content: 'goal' }],
    tools: [{ name: 'tool-not-sent' }],
    format: { type: 'json_object' }
  });

  assert.equal(result.text, 'safe answer');
  assert.equal(captured.url, ProviderCatalog.get('openai').endpoint + '/chat/completions');
  assert.equal(captured.options.method, 'POST');
  assert.equal(captured.options.redirect, 'manual');
  assert.equal(captured.options.headers.authorization, 'Bearer TEST-SECRET-NOT-REAL');
  const body = JSON.parse(captured.options.body);
  assert.deepEqual(Object.keys(body), ['model', 'messages']);
  assert.equal(body.model, ProviderCatalog.get('openai').defaultModel);
  assert.equal(body.tools, undefined);
  assert.equal(body.response_format, undefined);
  assert.equal(jsonCalled, false);
  assert.equal(Object.values(adapter).includes('TEST-SECRET-NOT-REAL'), false);
});

test('adapter rechecks the vault key before fetch', async () => {
  let calls = 0;
  const vault = new TransientCredentialVault({ allowedProviderIds: ['openai'] });
  const adapter = new ExternalProviderAdapter({
    provider: ProviderCatalog.get('openai'),
    credentialVault: vault,
    fetchImpl: async () => { calls += 1; }
  });
  assert.equal(adapter.available(), false);
  await assert.rejects(() => adapter.complete({
    messages: [{ role: 'user', content: 'goal' }]
  }), error => error.code === 'MODEL_PROVIDER_CREDENTIAL_MISSING');
  assert.equal(calls, 0);
});

test('network TypeError becomes a fixed upstream error and is never retried', async () => {
  let calls = 0;
  const { adapter } = setup(async () => {
    calls += 1;
    throw new TypeError('UPSTREAM_SECRET_SENTINEL');
  });
  await assert.rejects(() => adapter.complete({
    messages: [{ role: 'user', content: 'goal' }]
  }), error => error.code === 'MODEL_PROVIDER_UPSTREAM_FAILED' &&
    !error.message.includes('UPSTREAM_SECRET_SENTINEL') &&
    !error.message.includes('gpt-5.6-sol'));
  assert.equal(calls, 1);
});

test('adapter stops reading when the response byte limit is exceeded', async () => {
  const { adapter } = setup(async () => ({
    status: 200,
    headers: { get: () => null },
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('x'.repeat(64)));
        controller.close();
      }
    }),
    json() { throw new Error('response.json must not be used'); }
  }), { maxResponseBytes: 16 });

  await assert.rejects(() => adapter.complete({
    messages: [{ role: 'user', content: 'goal' }]
  }), error => error.code === 'MODEL_PROVIDER_RESPONSE_TOO_LARGE');
});

test('upstream HTTP errors do not parse or expose provider error bodies', async () => {
  const { adapter } = setup(async () => ({
    status: 429,
    headers: { get: () => null },
    body: new ReadableStream({ start(controller) { controller.close(); } }),
    json() { throw new Error('PROVIDER_ERROR_SENTINEL'); }
  }));
  await assert.rejects(() => adapter.complete({
    messages: [{ role: 'user', content: 'goal' }]
  }), error => error.code === 'MODEL_PROVIDER_UPSTREAM_FAILED' &&
    !error.message.includes('PROVIDER_ERROR_SENTINEL'));
});


test('adapter does not follow a 3xx Location and performs exactly one fetch', async () => {
  let calls = 0;
  const { adapter } = setup(async () => {
    calls += 1;
    return { status: 302, headers: { get: name => name === 'location' ? 'https://redirect.invalid/steal' : null } };
  });
  await assert.rejects(() => adapter.complete({
    messages: [{ role: 'user', content: 'goal' }]
  }), error => error.code === 'MODEL_PROVIDER_UPSTREAM_FAILED');
  assert.equal(calls, 1);
});

test('adapter maps timeout and caller cancellation to stable codes', async () => {
  const timed = setup((_url, options) => new Promise((resolve, reject) => {
    options.signal.addEventListener('abort', () => {
      reject(Object.assign(new Error('timeout sentinel'), { name: 'AbortError' }));
    }, { once: true });
  }), { timeoutMs: 10 });
  await assert.rejects(() => timed.adapter.complete({
    messages: [{ role: 'user', content: 'goal' }]
  }), error => error.code === 'MODEL_PROVIDER_TIMEOUT' &&
    !error.message.includes('timeout sentinel'));

  const controller = new AbortController();
  controller.abort();
  const cancelled = setup(async (_url, options) => {
    assert.equal(options.signal.aborted, true);
    throw Object.assign(new Error('caller abort sentinel'), { name: 'AbortError' });
  });
  await assert.rejects(() => cancelled.adapter.complete({
    messages: [{ role: 'user', content: 'goal' }],
    signal: controller.signal
  }), error => error.code === 'MODEL_PROVIDER_ABORTED' &&
    !error.message.includes('caller abort sentinel'));
  timed.vault.clear();
  cancelled.vault.clear();
});


async function collectStream(stream) {
  const chunks = [];
  for await (const item of stream) chunks.push(item);
  return chunks;
}

test('external adapter parses split OpenAI-compatible SSE and stops at DONE', async () => {
  const body = 'data: {"choices":[{"delta":{"content":"Hello "}}]}\n\ndata: {"choices":[{"delta":{"content":"world"}}]}\n\ndata: [DONE]\n\n';
  const { adapter } = setup(async (_url, options) => {
    assert.equal(options.redirect, 'manual');
    assert.equal(options.headers.accept, 'text/event-stream');
    assert.equal(JSON.parse(options.body).stream, true);
    const bytes = new TextEncoder().encode(body);
    return {
      status: 200,
      headers: { get: () => String(bytes.byteLength) },
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(bytes.slice(0, 22));
          controller.enqueue(bytes.slice(22, 61));
          controller.enqueue(bytes.slice(61));
          controller.close();
        }
      })
    };
  });
  assert.deepEqual(await collectStream(adapter.completeStream({
    messages: [{ role: 'user', content: 'goal' }]
  })), [
    { type: 'delta', text: 'Hello ' },
    { type: 'delta', text: 'world' },
    { type: 'done' }
  ]);
});

test('external adapter rejects streaming without consented credential, bounds text and maps aborts', async () => {
  const vault = new TransientCredentialVault({ allowedProviderIds: ['openai'] });
  const missing = new ExternalProviderAdapter({
    provider: ProviderCatalog.get('openai'), credentialVault: vault,
    fetchImpl: async () => { throw new Error('must not fetch'); }
  });
  await assert.rejects(async () => { for await (const _ of missing.completeStream({
    messages: [{ role: 'user', content: 'goal' }]
  })) {} }, error => error.code === 'MODEL_PROVIDER_CREDENTIAL_MISSING');

  const large = setup(async () => streamResponse(
    'data: {"choices":[{"delta":{"content":"' + 'x'.repeat(12001) + '"}}]}\n\ndata: [DONE]\n\n'
  ));
  await assert.rejects(async () => { for await (const _ of large.adapter.completeStream({
    messages: [{ role: 'user', content: 'goal' }]
  })) {} }, error => error.code === 'MODEL_PROVIDER_RESPONSE_TOO_LARGE');

  const caller = new AbortController();
  caller.abort();
  const aborted = setup(async () => { throw new Error('must not fetch'); });
  await assert.rejects(async () => { for await (const _ of aborted.adapter.completeStream({
    messages: [{ role: 'user', content: 'goal' }], signal: caller.signal
  })) {} }, error => error.code === 'MODEL_PROVIDER_ABORTED');
  large.vault.clear();
  aborted.vault.clear();
});

test('external adapter rejects HTTP failures and streams missing the DONE terminator', async () => {
  const failed = setup(async () => ({ status: 429, headers: { get: () => null } }));
  await assert.rejects(async () => { for await (const _ of failed.adapter.completeStream({
    messages: [{ role: 'user', content: 'goal' }]
  })) {} }, error => error.code === 'MODEL_PROVIDER_UPSTREAM_FAILED');

  const incomplete = setup(async () => streamResponse(
    'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'
  ));
  await assert.rejects(async () => { for await (const _ of incomplete.adapter.completeStream({
    messages: [{ role: 'user', content: 'goal' }]
  })) {} }, error => error.code === 'MODEL_PROVIDER_RESPONSE_INVALID');
  failed.vault.clear();
  incomplete.vault.clear();
});


test('external streaming maps timeout to the stable timeout code', async () => {
  const timed = setup((_url, options) => new Promise((resolve, reject) => {
    options.signal.addEventListener('abort', () => reject(new Error('timeout sentinel')), { once: true });
  }), { timeoutMs: 5 });
  await assert.rejects(async () => { for await (const _ of timed.adapter.completeStream({
    messages: [{ role: 'user', content: 'goal' }]
  })) {} }, error => error.code === 'MODEL_PROVIDER_TIMEOUT' &&
    !error.message.includes('timeout sentinel'));
  timed.vault.clear();
});

test('external streaming cancellation during a body read cancels the reader immediately', async () => {
  const caller = new AbortController();
  let cancelled = false;
  const { adapter, vault } = setup(async () => ({
    status: 200,
    headers: { get: () => null },
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(
          'data: {"choices":[{"delta":{"content":"part"}}]}\n\n'
        ));
      },
      cancel() { cancelled = true; }
    })
  }));
  const iterator = adapter.completeStream({
    messages: [{ role: 'user', content: 'goal' }], signal: caller.signal
  });
  assert.deepEqual(await iterator.next(), { value: { type: 'delta', text: 'part' }, done: false });
  caller.abort();
  await assert.rejects(() => iterator.next(), error => error.code === 'MODEL_PROVIDER_ABORTED');
  assert.equal(cancelled, true);
  vault.clear();
});

test('external streaming enforces the byte response limit while reading', async () => {
  let cancelled = false;
  const { adapter, vault } = setup(async () => ({
    status: 200,
    headers: { get: () => null },
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('x'.repeat(64)));
      },
      cancel() { cancelled = true; }
    })
  }), { maxResponseBytes: 16 });
  await assert.rejects(async () => { for await (const _ of adapter.completeStream({
    messages: [{ role: 'user', content: 'goal' }]
  })) {} }, error => error.code === 'MODEL_PROVIDER_RESPONSE_TOO_LARGE');
  assert.equal(cancelled, true);
  vault.clear();
});


test('external complete and completeStream produce the same full text', async () => {
  const fullText = 'same external answer';
  const complete = setup(async () => streamResponse(JSON.stringify({
    choices: [{ message: { content: fullText } }]
  })));
  const streaming = setup(async () => streamResponse(
    'data: {"choices":[{"delta":{"content":"same external "}}]}\n\n' +
    'data: {"choices":[{"delta":{"content":"answer"}}]}\n\n' +
    'data: [DONE]\n\n'
  ));
  const result = await complete.adapter.complete({
    messages: [{ role: 'user', content: 'goal' }]
  });
  const deltas = [];
  for await (const item of streaming.adapter.completeStream({
    messages: [{ role: 'user', content: 'goal' }]
  })) {
    if (item.type === 'delta') deltas.push(item.text);
  }
  assert.equal(deltas.join(''), result.text);
  complete.vault.clear();
  streaming.vault.clear();
});
