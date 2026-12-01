'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const ProviderCatalog = require('../../../../src/core/model/provider-catalog');
const RequestPolicy = require('../../../../src/core/model/provider-request-policy');

test('external request body contains model and messages only', () => {
  const provider = ProviderCatalog.get('openai');
  const prepared = RequestPolicy.prepareRequest(provider, {
    messages: [{ role: 'system', content: 'system' }, { role: 'user', content: 'goal' }],
    tools: [{ name: 'not-sent' }],
    format: { type: 'json_object' }
  });
  assert.deepEqual(Object.keys(prepared.body), ['model', 'messages']);
  assert.equal(prepared.url, provider.endpoint + '/chat/completions');
  assert.equal(prepared.body.model, provider.defaultModel);
  assert.deepEqual(prepared.body.messages, [
    { role: 'system', content: 'system' },
    { role: 'user', content: 'goal' }
  ]);
});

test('request policy rejects endpoint changes and non-HTTPS endpoints', () => {
  const provider = ProviderCatalog.get('openai');
  assert.throws(() => RequestPolicy.prepareRequest({ ...provider, endpoint: 'http://127.0.0.1/v1' }, {
    messages: [{ role: 'user', content: 'hello' }]
  }), error => error.code === 'MODEL_PROVIDER_REQUEST_INVALID');
  assert.throws(() => RequestPolicy.prepareRequest({ ...provider, endpoint: 'https://attacker.example/v1' }, {
    messages: [{ role: 'user', content: 'hello' }]
  }), error => error.code === 'MODEL_PROVIDER_REQUEST_INVALID');
});

test('request policy rejects malformed model names and messages', () => {
  const provider = ProviderCatalog.get('openai');
  for (const model of [' model ', 'x'.repeat(129), 'bad\u0001model', 42]) {
    assert.throws(() => RequestPolicy.prepareRequest(provider, {
      model, messages: [{ role: 'user', content: 'hello' }]
    }), error => error.code === 'MODEL_PROVIDER_MODEL_INVALID');
  }
  assert.throws(() => RequestPolicy.prepareRequest(provider, {
    messages: [{ role: 'tool', content: 'not allowed' }]
  }), error => error.code === 'MODEL_PROVIDER_REQUEST_INVALID');
});

test('request policy rejects requests exceeding the byte limit', () => {
  const provider = ProviderCatalog.get('openai');
  assert.throws(() => RequestPolicy.prepareRequest(provider, {
    messages: [{ role: 'user', content: 'x'.repeat(RequestPolicy.MAX_REQUEST_BYTES) }]
  }), error => error.code === 'MODEL_PROVIDER_REQUEST_TOO_LARGE');
});
