'use strict';

class ModelRouter {
  #providers = new Map();
  #policy;
  #consentGate;

  constructor({ providers = [], policy = null, consentGate } = {}) {
    if (!consentGate || (typeof consentGate !== 'function' && typeof consentGate.authorize !== 'function')) {
      throw Object.assign(new Error('Model consent gate is required'), { code: 'MODEL_CONSENT_GATE_REQUIRED' });
    }
    this.#policy = policy === null ? () => true : policy;
    this.#consentGate = consentGate;
    for (const provider of providers) this.register(provider);
    Object.preventExtensions(this);
  }

  register(provider) {
    if (!provider || !provider.id || typeof provider.complete !== 'function') throw new TypeError('Invalid model provider');
    if (this.#providers.has(provider.id)) throw new Error('Model provider already registered');
    this.#providers.set(provider.id, provider);
    return this.providerFor(provider.id);
  }

  list() {
    return [...this.#providers.values()].map(provider => ({
      id: provider.id, capabilities: [...new Set(provider.capabilities || [])],
      costClass: provider.costClass || 'unknown', locality: provider.locality || 'remote'
    }));
  }

  consentAllowed(provider) {
    if (provider.locality === 'local') return true;
    try {
      return (typeof this.#consentGate === 'function'
        ? this.#consentGate(provider) : this.#consentGate.authorize(provider)) === true;
    } catch { return false; }
  }

  providerAvailable(provider) {
    const check = typeof provider.available === 'function'
      ? provider.available
      : typeof provider.hasKey === 'function' ? provider.hasKey : null;
    if (!check) return true;
    try { return check.call(provider) === true; }
    catch { return false; }
  }

  consentError(id) {
    return Object.assign(new Error('Consent required for model provider ' + String(id)), {
      code: 'MODEL_PROVIDER_CONSENT_REQUIRED'
    });
  }

  availabilityError() {
    return Object.assign(new Error('No external model provider credential is available'), {
      code: 'MODEL_PROVIDER_CREDENTIAL_MISSING'
    });
  }

  assertConsent(provider) {
    if (!this.consentAllowed(provider)) throw this.consentError(provider.id);
  }

  assertAvailable(provider) {
    if (provider.locality !== 'local' && !this.providerAvailable(provider)) {
      throw this.availabilityError();
    }
  }

  route(request = {}) {
    const capable = [...this.#providers.values()].filter(provider => this.supports(provider, request));
    const consented = [];
    const denied = [];
    for (const provider of capable) {
      if (this.consentAllowed(provider)) consented.push(provider);
      else if (provider.locality !== 'local') denied.push(provider);
    }

    const permitted = consented.filter(provider => this.#policy(provider, request) !== false);
    const candidates = permitted.filter(provider => this.providerAvailable(provider));
    if (!candidates.length) {
      if (permitted.some(provider => provider.locality !== 'local')) throw this.availabilityError();
      if (denied.length && permitted.length === 0) throw this.consentError(denied[0].id);
      throw Object.assign(new Error('No model provider satisfies the routing policy'), {
        code: 'MODEL_ROUTE_UNAVAILABLE'
      });
    }

    const selected = candidates.sort((a, b) => this.score(b, request) - this.score(a, request))[0];
    if (!selected) throw Object.assign(new Error('No model provider supports the requested capability'), {
      code: 'MODEL_CAPABILITY_UNAVAILABLE'
    });
    return { providerId: selected.id, reason: this.routeReason(selected, request) };
  }

  providerFor(providerId) {
    const router = this;
    const provider = this.#providers.get(providerId);
    if (!provider) throw Object.assign(new Error('Unknown model provider ' + String(providerId)), {
      code: 'MODEL_PROVIDER_NOT_FOUND'
    });
    return Object.freeze({
      id: provider.id,
      capabilities: Object.freeze([...new Set(provider.capabilities || [])]),
      locality: provider.locality || 'remote',
      costClass: provider.costClass || 'unknown',
      supportsStreaming: typeof provider.completeStream === 'function',
      complete: async request => {
        router.assertConsent(provider);
        if (router.#policy(provider, request || {}) === false) {
          throw Object.assign(new Error('Model provider is not authorized: ' + String(provider.id)), {
            code: 'MODEL_PROVIDER_NOT_AUTHORIZED'
          });
        }
        router.assertAvailable(provider);
        return provider.complete(request);
      },
      completeStream: async function* (request = {}) {
        router.assertConsent(provider);
        if (router.#policy(provider, request) === false) {
          throw Object.assign(new Error('Model provider is not authorized'), {
            code: 'MODEL_PROVIDER_NOT_AUTHORIZED'
          });
        }
        router.assertAvailable(provider);
        if (typeof provider.completeStream !== 'function') {
          throw Object.assign(new Error('Model provider does not support streaming'), {
            code: 'MODEL_STREAM_UNAVAILABLE'
          });
        }
        let done = false;
        for await (const item of provider.completeStream(request)) {
          if (item?.type === 'delta' && typeof item.text === 'string' && item.text.length) {
            yield { type: 'delta', text: item.text };
          } else if (item?.type === 'done' && Object.keys(item).length === 1) {
            done = true;
            yield { type: 'done' };
            break;
          } else {
            throw Object.assign(new Error('Model provider emitted an invalid stream item'), {
              code: 'MODEL_PROVIDER_RESPONSE_INVALID'
            });
          }
        }
        if (!done) throw Object.assign(new Error('Model provider stream ended incomplete'), {
          code: 'MODEL_PROVIDER_RESPONSE_INVALID'
        });
      }
    });
  }

  async complete(request = {}) {
    const route = this.route(request);
    const provider = this.#providers.get(route.providerId);
    this.assertConsent(provider);
    this.assertAvailable(provider);
    const result = await provider.complete(request);
    return { ...result, routing: route };
  }

  async *completeStream(request = {}) {
    const route = this.route(request);
    const provider = this.#providers.get(route.providerId);
    this.assertConsent(provider);
    this.assertAvailable(provider);
    if (typeof provider.completeStream !== 'function') {
      throw Object.assign(new Error('Model provider does not support streaming'), {
        code: 'MODEL_STREAM_UNAVAILABLE'
      });
    }
    let done = false;
    for await (const item of provider.completeStream(request)) {
      if (item?.type === 'delta' && typeof item.text === 'string' && item.text.length) {
        yield { type: 'delta', text: item.text };
      } else if (item?.type === 'done' && Object.keys(item).length === 1) {
        done = true;
        yield { type: 'done' };
        break;
      } else {
        throw Object.assign(new Error('Model provider emitted an invalid stream item'), {
          code: 'MODEL_PROVIDER_RESPONSE_INVALID'
        });
      }
    }
    if (!done) throw Object.assign(new Error('Model provider stream ended incomplete'), {
      code: 'MODEL_PROVIDER_RESPONSE_INVALID'
    });
  }

  supports(provider, request) {
    const required = Array.isArray(request.requiredCapabilities) ? request.requiredCapabilities : [];
    const capabilities = new Set(provider.capabilities || []);
    return required.every(capability => capabilities.has(capability));
  }

  score(provider, request) {
    const explicitRemote = request.preferredLocality === 'remote';
    const locality = explicitRemote
      ? (provider.locality === 'remote' ? 1000000 : 0)
      : (provider.locality === 'local' ? 1000000 : 0);
    const cost = request.preferredCostClass && provider.costClass === request.preferredCostClass ? 50 : 0;
    return locality + cost + (provider.capabilities || []).length;
  }

  routeReason(provider, request) {
    return {
      providerId: provider.id, locality: provider.locality || 'remote',
      costClass: provider.costClass || 'unknown',
      requiredCapabilities: [...(request.requiredCapabilities || [])],
      preferredLocality: request.preferredLocality || null,
      preferredCostClass: request.preferredCostClass || null
    };
  }
}

module.exports = ModelRouter;
