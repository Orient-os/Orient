'use strict';

const TransientCredentialVault = require('./transient-credential-vault');

function createCredentialVault({ mode = 'memory', allowedProviderIds = [] } = {}) {
  if (mode !== 'memory') {
    const error = new Error('CREDENTIAL_VAULT_MODE_UNSUPPORTED');
    error.code = 'CREDENTIAL_VAULT_MODE_UNSUPPORTED';
    throw error;
  }
  return new TransientCredentialVault({ allowedProviderIds });
}

module.exports = {
  createCredentialVault
};
