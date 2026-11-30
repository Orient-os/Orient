'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createCredentialVault } = require('../../../../src/infrastructure/security/credential-vault-factory');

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
  const before = { ...process.env };
  assert.throws(
    () => createCredentialVault({ mode: 'persistent', allowedProviderIds: ['openai'] }),
    error => error.code === 'CREDENTIAL_VAULT_MODE_UNSUPPORTED'
  );
  assert.deepEqual(process.env, before);
});
