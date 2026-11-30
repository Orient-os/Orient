'use strict';

const ISO = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function isIsoTimestamp(value) {
  if (typeof value !== 'string') return false;
  const match = ISO.exec(value);
  if (!match || !Number.isFinite(Date.parse(value))) return false;
  const [, y, m, d, h, min, s] = match.map(Number);
  const date = new Date(Date.UTC(y, m - 1, d, h, min, s));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 &&
    date.getUTCDate() === d && date.getUTCHours() === h &&
    date.getUTCMinutes() === min && date.getUTCSeconds() === s;
}

function endpointOrigin(provider) {
  if (typeof provider?.endpoint !== 'string') return null;
  try {
    const url = new URL(provider.endpoint);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password
      ? url.origin : null;
  } catch { return null; }
}

class ProviderConsentPolicy {
  constructor({ repository, now = () => new Date().toISOString() } = {}) {
    if (!repository || typeof repository.read !== 'function' || typeof repository.write !== 'function') {
      throw new TypeError('Provider consent repository is required');
    }
    if (typeof now !== 'function') throw new TypeError('now must be a function');
    this.repository = repository;
    this.now = now;
  }

  authorize(provider) {
    if (provider?.locality === 'local') return true;
    const id = typeof provider?.id === 'string' && provider.id.trim() ? provider.id : null;
    const endpoint = endpointOrigin(provider);
    if (!id || !endpoint) return false;
    try {
      return this.repository.read().some(record =>
        record.providerId === id && record.endpoint === endpoint && record.revokedAt === null
      );
    } catch { return false; }
  }

  grant(provider) {
    const id = typeof provider?.id === 'string' && provider.id.trim() ? provider.id : null;
    const endpoint = endpointOrigin(provider);
    const grantedAt = this.now();
    if (!id || !endpoint || !isIsoTimestamp(grantedAt)) {
      throw Object.assign(new Error('Invalid consent for provider ' + String(id || 'unknown')), {
        code: 'MODEL_PROVIDER_CONSENT_INVALID'
      });
    }
    const record = { providerId: id, endpoint, grantedAt, revokedAt: null };
    const records = this.repository.read().filter(item => item.providerId !== id);
    this.repository.write([...records, record]);
    return record;
  }

  revoke(provider) {
    const id = typeof provider?.id === 'string' && provider.id.trim() ? provider.id : null;
    const endpoint = endpointOrigin(provider);
    if (!id || !endpoint) throw Object.assign(new Error('Invalid consent for provider ' + String(id || 'unknown')), {
      code: 'MODEL_PROVIDER_CONSENT_INVALID'
    });
    const records = this.repository.read();
    const index = records.findIndex(item => item.providerId === id && item.endpoint === endpoint);
    if (index < 0) return false;
    const revokedAt = this.now();
    if (!isIsoTimestamp(revokedAt)) throw Object.assign(new Error('Invalid consent timestamp for provider ' + id), {
      code: 'MODEL_PROVIDER_CONSENT_INVALID'
    });
    records[index] = { ...records[index], revokedAt };
    this.repository.write(records);
    return true;
  }
}

ProviderConsentPolicy.isIsoTimestamp = isIsoTimestamp;
module.exports = ProviderConsentPolicy;
