'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  CredentialVaultInterface,
  CREDENTIAL_VAULT_METHODS,
  assertCredentialVault
} = require('../../../../src/core/security/credential-vault.interface');

test('credential vault interface exposes the six-method contract and has no infrastructure dependency', () => {
  assert.deepEqual(CREDENTIAL_VAULT_METHODS, [
    'setSecret',
    'getSecret',
    'hasSecret',
    'deleteSecret',
    'clear'
  ]);
  assert.equal(typeof CredentialVaultInterface, 'function');

  const source = fs.readFileSync(
    path.join(__dirname, '../../../../src/core/security/credential-vault.interface.js'),
    'utf8'
  );
  assert.doesNotMatch(source, /require\s*\(\s*['"][^'"]*infrastructure\//);
  assert.doesNotMatch(source, /from\s+['"][^'"]*infrastructure\//);

  const implementation = {
    closed: false,
    setSecret() {},
    getSecret() {},
    hasSecret() {},
    deleteSecret() {},
    clear() {}
  };
  assert.equal(assertCredentialVault(implementation), implementation);
  assert.throws(() => assertCredentialVault({ ...implementation, closed: true }), TypeError);
  assert.throws(() => assertCredentialVault({ closed: false }), TypeError);
});
