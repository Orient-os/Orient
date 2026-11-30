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

  consentError(id) {
    return Object.assign(new Error('Consent required for model provider ' + String(id)), {
      code: 'MODEL_PROVIDER_CONSENT_REQUIRED'
    });
  }

  assertConsent(provider) {
    if (!this.consentAllowed(provider)) throw this.consentError(provider.id);
  }

  route(request = {}) {
    const capable = [...this.#providers.values()].filter(provider => this.supports(provider, request));
    const consented = [];
    const denied = [];
    for (const provider of capable) {
      if (this.consentAllowed(provider)) consented.push(provider);
      else if (provider.locality !== 'local') denied.push(provider);
    }
    const candidates = consented.filter(provider => this.#policy(provider, request) !== false);
    if (!candidates.length) {
      if (denied.length) throw this.consentError(denied[0].id);
      throw Object.assign(new Error('No model provider satisfies the routing policy'), { code: 'MODEL_ROUTE_UNAVAILABLE' });
    }
    const selected = candidates.sort((a, b) => this.score(b, request) - this.score(a, request))[0];
    if (!selected) throw Object.assign(new Error('No model provider supports the requested capability'), {
      code: 'MODEL_CAPABILITY_UNAVAILABLE'
    });
    return { providerId: selected.id, reason: this.routeReason(selected, request) };
  }

  providerFor(providerId) {
    const provider = this.#providers.get(providerId);
    if (!provider) throw Object.assign(new Error('Unknown model provider ' + String(providerId)), {
      code: 'MODEL_PROVIDER_NOT_FOUND'
    });
    return Object.freeze({
      id: provider.id,
      capabilities: Object.freeze([...new Set(provider.capabilities || [])]),
      locality: provider.locality || 'remote',
      costClass: provider.costClass || 'unknown',
      complete: async request => {
        this.assertConsent(provider);
        if (this.#policy(provider, request || {}) === false) {
          throw Object.assign(new Error('Model provider is not authorized: ' + String(provider.id)), {
            code: 'MODEL_PROVIDER_NOT_AUTHORIZED'
          });
        }
        return provider.complete(request);
      }
    });
  }

  async complete(request = {}) {
    const route = this.route(request);
    const provider = this.#providers.get(route.providerId);
    this.assertConsent(provider);
    const result = await provider.complete(request);
    return { ...result, routing: route };
  }

  supports(provider, request) {
    const required = Array.isArray(request.requiredCapabilities) ? request.requiredCapabilities : [];
    const capabilities = new Set(provider.capabilities || []);
    return required.every(capability => capabilities.has(capability));
  }

  score(provider, request) {
    const locality = request.preferredLocality && provider.locality === request.preferredLocality ? 100 : 0;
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
