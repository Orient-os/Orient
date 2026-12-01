'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createCredentialVault } = require('../../../src/infrastructure/security/credential-vault-factory');

test('factory creates a real in-memory vault and an empty allowlist denies all providers', () => {
  const vault = createCredentialVault();
  assert.equal(vault.closed, false);
  assert.throws(
    () => vault.setSecret('openai', 'TEST-SECRET-NOT-REAL'),
    error => error.code === 'CREDENTIAL_PROVIDER_UNKNOWN'
  );
  vault.clear();
});

test('factory rejects unsupported modes without fallback or environment lookup', () => {
  const factorySource = fs.readFileSync(
    path.join(__dirname, '../../../src/infrastructure/security/credential-vault-factory.js'),
    'utf8'
  );
  const before = [process.env.ORIENT_MODEL_PROVIDER, process.env.ORIENT_OLLAMA_BASE_URL];
  assert.equal(factorySource.includes('process.env'), false);
  assert.throws(
    () => createCredentialVault({ mode: 'persistent', allowedProviderIds: ['openai'] }),
    error => error.code === 'CREDENTIAL_VAULT_MODE_UNSUPPORTED'
  );
  assert.deepEqual(
    [process.env.ORIENT_MODEL_PROVIDER, process.env.ORIENT_OLLAMA_BASE_URL],
    before
  );
});
