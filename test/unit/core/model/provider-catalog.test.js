'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const ProviderCatalog = require('../../../../src/core/model/provider-catalog');

test('external provider catalog contains exactly the four approved providers', () => {
  assert.deepEqual(ProviderCatalog.list().map(provider => provider.id).sort(),
    ['gemini', 'groq', 'openai', 'openrouter']);
  assert.equal(ProviderCatalog.get('custom'), null);
});

test('every catalog endpoint is fixed HTTPS and has a bounded default model', () => {
  for (const provider of ProviderCatalog.list()) {
    const endpoint = new URL(provider.endpoint);
    assert.equal(endpoint.protocol, 'https:');
    assert.equal(endpoint.username, '');
    assert.equal(endpoint.password, '');
    assert.equal(endpoint.search, '');
    assert.equal(endpoint.hash, '');
    assert.equal(typeof provider.defaultModel, 'string');
    assert.ok(provider.defaultModel.length > 0 && provider.defaultModel.length <= 128);
  }
});

test('catalog entries are immutable', () => {
  const provider = ProviderCatalog.get('openai');
  assert.equal(Object.isFrozen(provider), true);
  assert.equal(Object.isFrozen(ProviderCatalog.list()), false);
});
