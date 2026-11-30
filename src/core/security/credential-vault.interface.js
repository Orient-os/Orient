'use strict';

const CREDENTIAL_VAULT_METHODS = Object.freeze([
  'setSecret',
  'getSecret',
  'hasSecret',
  'deleteSecret',
  'clear'
]);

class CredentialVaultInterface {
  get closed() {
    throw new TypeError('Credential vault implementations must expose closed');
  }

  setSecret() {
    throw new TypeError('Credential vault implementation required');
  }

  getSecret() {
    throw new TypeError('Credential vault implementation required');
  }

  hasSecret() {
    throw new TypeError('Credential vault implementation required');
  }

  deleteSecret() {
    throw new TypeError('Credential vault implementation required');
  }

  clear() {
    throw new TypeError('Credential vault implementation required');
  }
}

function assertCredentialVault(vault) {
  if (!vault || (typeof vault !== 'object' && typeof vault !== 'function')) {
    throw new TypeError('credentialVault must implement the credential vault contract');
  }

  for (const method of CREDENTIAL_VAULT_METHODS) {
    if (typeof vault[method] !== 'function') {
      throw new TypeError('credentialVault must implement the credential vault contract');
    }
  }

  let closed;
  try {
    closed = vault.closed;
  } catch {
    throw new TypeError('credentialVault must expose an open closed state');
  }

  if (closed !== false) {
    throw new TypeError('credentialVault must be open when injected');
  }

  return vault;
}

module.exports = {
  CredentialVaultInterface,
  CREDENTIAL_VAULT_METHODS,
  assertCredentialVault
};
