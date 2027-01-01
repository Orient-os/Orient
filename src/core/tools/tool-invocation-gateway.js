'use strict';

const { types } = require('node:util');
const AppError = require('../errors/AppError');

// Identity, never a serialized token. Module-private; per-gateway entry
// equality also rejects handles minted by another instance of this module.
const issuedHandles = new WeakSet();

function fail(code, status = 403) {
  throw new AppError('Tool invocation gateway refused the request', status, code);
}

function ownData(value, key) {
  if (value === null || typeof value !== 'object' || types.isProxy(value)) {
    fail('TOOL_GATEWAY_BINDING_INVALID', 400);
  }
  const d = Object.getOwnPropertyDescriptor(value, key);
  if (!d || !Object.hasOwn(d, 'value')) fail('TOOL_GATEWAY_BINDING_INVALID', 400);
  return d.value;
}

// This is an isolated, inactive composition seam. The catalog resolver and
// registrations are trusted startup inputs, not model/user input. No grants,
// resource broker, real tool wiring, validation of live arguments or audit
// issuance is implemented by this stage.
function createToolInvocationGateway({ getActiveCatalog } = {}) {
  if (typeof getActiveCatalog !== 'function') fail('TOOL_GATEWAY_CATALOG_UNAVAILABLE', 503);
  const entries = new Map();
  let sealed = false;

  function readCatalog() {
    try {
      const catalog = getActiveCatalog();
      if (catalog === null) return null;
      if (!catalog || types.isProxy(catalog) || !Object.isFrozen(catalog)) throw new TypeError();
      const get = Object.getOwnPropertyDescriptor(catalog, 'get');
      const list = Object.getOwnPropertyDescriptor(catalog, 'list');
      if (!get || !list || typeof get.value !== 'function' || typeof list.value !== 'function') throw new TypeError();
      return { catalog, get: get.value, list: list.value };
    } catch (_) {
      fail('TOOL_GATEWAY_CATALOG_UNAVAILABLE', 503);
    }
  }

  function lookup(name, version) {
    const catalog = readCatalog();
    if (!catalog) return { spec: null, exists: false };
    try {
      const spec = Reflect.apply(catalog.get, catalog.catalog, [name, version]);
      const all = Reflect.apply(catalog.list, catalog.catalog, []);
      if (!Array.isArray(all) || !Object.isFrozen(all)) throw new TypeError();
      if (spec !== null && (!Object.isFrozen(spec) || spec.name !== name ||
          spec.version !== version || !all.includes(spec))) throw new TypeError();
      return { spec, exists: all.some(item => item.name === name) };
    } catch (_) {
      fail('TOOL_GATEWAY_CATALOG_UNAVAILABLE', 503);
    }
  }

  function activeError(entry) {
    if (entry.revoked) return entry.revoked;
    const active = lookup(entry.spec.name, entry.spec.version);
    if (active.spec !== entry.spec) {
      entry.revoked = active.exists ? 'TOOL_GATEWAY_VERSION_STALE' : 'TOOL_GATEWAY_DISABLED';
    }
    return entry.revoked;
  }

  function verifyActive(entry) {
    const code = activeError(entry);
    if (code) fail(code);
  }

  function dispatch(handle, input) {
    if (!issuedHandles.has(handle)) fail('TOOL_GATEWAY_INVALID_HANDLE');
    const entry = entries.get(handle.name);
    if (!entry || entry.handle !== handle) fail('TOOL_GATEWAY_INVALID_HANDLE');
    if (!sealed) fail('TOOL_GATEWAY_NOT_SEALED');
    verifyActive(entry); // Synchronous, immediately before calling the captured handler.
    return Reflect.apply(entry.execute, undefined, [input]);
  }

  function register(binding) {
    if (sealed) fail('TOOL_GATEWAY_SEALED');
    const name = ownData(binding, 'name');
    const version = ownData(binding, 'version');
    const execute = ownData(binding, 'execute');
    if (typeof name !== 'string' || typeof version !== 'string' || typeof execute !== 'function' ||
        types.isProxy(execute) || Reflect.ownKeys(binding).length !== 3) {
      fail('TOOL_GATEWAY_BINDING_INVALID', 400);
    }
    if (entries.has(name)) fail('TOOL_GATEWAY_ALREADY_REGISTERED', 409);
    const { spec } = lookup(name, version);
    if (!spec) fail('TOOL_GATEWAY_SPEC_NOT_FOUND', 404);
    const metadata = Object.freeze({ name: spec.name, version: spec.version, effects: spec.effects,
      idempotency: spec.idempotency, capabilities: Object.freeze([...spec.capabilities]), risk: spec.risk });
    const handle = Object.freeze({
      name: spec.name, version: spec.version,
      execute(input) { return dispatch(this, input); }
    });
    const entry = { spec, metadata, execute, handle, revoked: null };
    issuedHandles.add(handle);
    entries.set(spec.name, entry);
    return handle;
  }

  function get(name, version) {
    const entry = entries.get(name);
    if (!entry || entry.spec.version !== version) return null;
    verifyActive(entry);
    return entry.handle;
  }

  const gateway = Object.freeze({
    register, get,
    has(name, version) {
      const entry = entries.get(name);
      return !!entry && entry.spec.version === version && !activeError(entry);
    },
    list() { return Object.freeze([...entries.values()].filter(entry => !activeError(entry)).map(entry => entry.metadata)); },
    seal() { sealed = true; return gateway; },
    execute(handle, input) { return dispatch(handle, input); }
  });
  return gateway;
}

module.exports = Object.freeze({ createToolInvocationGateway });
