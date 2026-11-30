'use strict';

const util = require('node:util');
const { CredentialVaultInterface } = require('../../core/security/credential-vault.interface');

const PROVIDER_ID_CHARACTER_PATTERN = /^[A-Za-z0-9._-]$/;
const SECRET_MAX_LENGTH = 4096;

function createVaultError(code, providerId) {
  const suffix = typeof providerId === 'string' && providerId.length > 0
    ? `: ${providerId}`
    : '';
  const error = new Error(`${code}${suffix}`);
  error.name = 'CredentialVaultError';
  error.code = code;
  return error;
}

function isValidProviderId(providerId) {
  return typeof providerId === 'string' && providerId.length >= 1 && providerId.length <= 64 &&
    Array.from(providerId).every(character => PROVIDER_ID_CHARACTER_PATTERN.test(character));
}

class TransientCredentialVault extends CredentialVaultInterface {
  #secrets = new Map();
  #allowedProviderIds;
  #closed = false;

  constructor({ allowedProviderIds = [] } = {}) {
    super();
    if (!Array.isArray(allowedProviderIds) || allowedProviderIds.some(id => !isValidProviderId(id))) {
      throw createVaultError('CREDENTIAL_PROVIDER_INVALID');
    }
    this.#allowedProviderIds = new Set(allowedProviderIds);
    Object.preventExtensions(this);
  }

  get closed() {
    return this.#closed;
  }

  setSecret(providerId, secret) {
    this.#assertOpen();
    this.#assertAllowedProvider(providerId);
    if (typeof secret !== 'string' || secret.length < 1 ||
        Array.from(secret).length > SECRET_MAX_LENGTH || /\s|[\u0000-\u001f\u007f]/u.test(secret)) {
      throw createVaultError('CREDENTIAL_SECRET_INVALID', providerId);
    }

    const previous = this.#secrets.get(providerId);
    if (previous) {
      try {
        previous.fill(0);
      } catch {
        this.#closed = true;
        this.#wipeAll();
        throw createVaultError('CREDENTIAL_VAULT_CLEAR_FAILED');
      }
    }

    this.#secrets.set(providerId, Buffer.from(secret, 'utf8'));
    return true;
  }

  getSecret(providerId) {
    this.#assertOpen();
    this.#assertAllowedProvider(providerId);
    const secret = this.#secrets.get(providerId);
    if (!secret) throw createVaultError('CREDENTIAL_NOT_FOUND', providerId);
    return secret.toString('utf8');
  }

  hasSecret(providerId) {
    this.#assertOpen();
    this.#assertAllowedProvider(providerId);
    return this.#secrets.has(providerId);
  }

  deleteSecret(providerId) {
    this.#assertOpen();
    this.#assertAllowedProvider(providerId);
    const secret = this.#secrets.get(providerId);
    if (!secret) return false;
    try {
      secret.fill(0);
    } catch {
      this.#closed = true;
      this.#wipeAll();
      throw createVaultError('CREDENTIAL_VAULT_CLEAR_FAILED');
    }
    this.#secrets.delete(providerId);
    return true;
  }

  clear() {
    if (this.#closed) return;
    this.#closed = true;
    if (!this.#wipeAll()) {
      throw createVaultError('CREDENTIAL_VAULT_CLEAR_FAILED');
    }
  }

  #assertOpen() {
    if (this.#closed) throw createVaultError('CREDENTIAL_VAULT_CLOSED');
  }

  #assertAllowedProvider(providerId) {
    if (!isValidProviderId(providerId)) {
      throw createVaultError('CREDENTIAL_PROVIDER_INVALID');
    }
    if (!this.#allowedProviderIds.has(providerId)) {
      throw createVaultError('CREDENTIAL_PROVIDER_UNKNOWN', providerId);
    }
  }

  #wipeAll() {
    let successful = true;
    for (const secret of this.#secrets.values()) {
      try {
        secret.fill(0);
      } catch {
        successful = false;
      }
    }
    this.#secrets.clear();
    return successful;
  }

  toJSON() {
    return { type: 'TransientCredentialVault', closed: this.#closed };
  }

  toString() {
    return '[TransientCredentialVault]';
  }

  [util.inspect.custom]() {
    return '[TransientCredentialVault]';
  }
}

module.exports = TransientCredentialVault;
