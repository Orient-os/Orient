'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const modulePath = '../../../../src/core/tools/tool-invocation-gateway';
const gatewayModule = require(modulePath);
const { createToolInvocationGateway } = gatewayModule;
const { createToolSpecCatalog } = require('../../../../src/core/tools/tool-spec');
const ToolRegistry = require('../../../../src/core/tools/tool.registry');

function fixture(name = 'synthetic.read', version = '1') {
  const counts = { execute: 0, reconcile: 0, verify: 0 };
  const spec = {
    name, version, effects: 'read_only', idempotency: 'reconcilable', capabilities: ['synthetic.read'], risk: 'low',
    input: { type: 'object', properties: { value: { type: 'string', maxLength: 32 } }, required: ['value'], additionalProperties: false },
    output: { type: 'object', properties: { value: { type: 'string', maxLength: 32 } }, required: ['value'], additionalProperties: false },
    limits: { maxInputBytes: 1024, maxOutputBytes: 1024, maxDepth: 4, maxItems: 8, timeoutMs: 1000 },
    scope: { resource: 'none', access: 'none' },
    cancellation: { beforeExecute: true, midExecute: false }, audit: { matchMetadata: 'optional' },
    verification: { kind: 'receipt' }
  };
  const tool = {
    name, description: 'inert fixture', effects: spec.effects, idempotency: spec.idempotency, capabilities: [...spec.capabilities], risk: spec.risk,
    execute(input) { counts.execute++; return { value: input.value }; },
    reconcile() { counts.reconcile++; return { value: 'inert' }; },
    verifyOutcome() { counts.verify++; return true; }
  };
  return { spec, tool, counts, binding: { name, version, execute: tool.execute } };
}
function catalog(fixtures) {
  return createToolSpecCatalog(fixtures.map(({ spec, tool }) => ({ spec, tool })), new Set(['synthetic.read']));
}
function setup(fixtures = [fixture()]) {
  const initial = catalog(fixtures);
  let active = initial;
  const gateway = createToolInvocationGateway({ getActiveCatalog: () => active });
  return { gateway, initial, switchTo(value) { active = value; }, fixtures };
}
const reject = (fn, code) => assert.throws(fn, { code });

test('R05: exported module and instance have only the closed invocation surface', () => {
  const { gateway, fixtures: [f] } = setup();
  assert.deepEqual(Reflect.ownKeys(gatewayModule), ['createToolInvocationGateway']);
  assert(Object.isFrozen(gatewayModule));
  assert.deepEqual(Reflect.ownKeys(gateway).sort(), ['execute','get','has','list','register','seal']);
  assert(Object.isFrozen(gateway));
  const handle = gateway.register(f.binding);
  assert.deepEqual(Reflect.ownKeys(handle).sort(), ['execute','name','version']);
  assert(Object.isFrozen(handle));
  for (const key of ['reconcile','verifyOutcome','handler','tools','authorizationRequired','executionAuthorizer','authorizeExecutionContext','issueGrant','map']) {
    assert.equal(gateway[key], undefined, key);
    assert.equal(handle[key], undefined, key);
  }
  assert.notEqual(handle.execute, f.tool.execute);
  assert.deepEqual(f.counts, { execute: 0, reconcile: 0, verify: 0 });
});

test('R05: registration, get and direct invocation share a single guarded dispatch', () => {
  const { gateway, fixtures: [f] } = setup();
  const handle = gateway.register(f.binding);
  assert.equal(gateway.get(f.spec.name, f.spec.version), handle);
  reject(() => handle.execute({ value: 'before' }), 'TOOL_GATEWAY_NOT_SEALED');
  reject(() => gateway.execute(handle, { value: 'before' }), 'TOOL_GATEWAY_NOT_SEALED');
  assert.equal(f.counts.execute, 0);
  gateway.seal();
  assert.deepEqual(handle.execute({ value: 'registered' }), { value: 'registered' });
  assert.deepEqual(gateway.get(f.spec.name, f.spec.version).execute({ value: 'get' }), { value: 'get' });
  assert.deepEqual(gateway.execute(handle, { value: 'direct' }), { value: 'direct' });
  assert.deepEqual(f.counts, { execute: 3, reconcile: 0, verify: 0 });
});

test('R05: ordinary, forged, copied, proxied and detached handles fail before dispatch', () => {
  const { gateway, fixtures: [f] } = setup();
  const handle = gateway.register(f.binding);
  gateway.seal();
  const copy = { ...handle };
  const forged = { name: handle.name, version: handle.version };
  const proxy = new Proxy(handle, { get() { throw Error('do not read forged proxy'); } });
  const detached = handle.execute;
  for (const value of [null, undefined, handle.name, 1, forged, copy, proxy, Object.create(handle), JSON.parse(JSON.stringify(handle))]) {
    reject(() => gateway.execute(value, { value: 'no' }), 'TOOL_GATEWAY_INVALID_HANDLE');
  }
  reject(() => copy.execute({ value: 'no' }), 'TOOL_GATEWAY_INVALID_HANDLE');
  reject(() => detached({ value: 'no' }), 'TOOL_GATEWAY_INVALID_HANDLE');
  reject(() => handle.execute.call(forged, { value: 'no' }), 'TOOL_GATEWAY_INVALID_HANDLE');
  assert.deepEqual(f.counts, { execute: 0, reconcile: 0, verify: 0 });
});

test('R05: foreign instance and independently loaded module handles are rejected', () => {
  const f = fixture();
  const current = catalog([f]);
  const first = createToolInvocationGateway({ getActiveCatalog: () => current });
  const second = createToolInvocationGateway({ getActiveCatalog: () => current });
  const h1 = first.register(f.binding);
  const h2 = second.register(f.binding);
  first.seal(); second.seal();
  reject(() => second.execute(h1, { value: 'no' }), 'TOOL_GATEWAY_INVALID_HANDLE');
  reject(() => first.execute(h2, { value: 'no' }), 'TOOL_GATEWAY_INVALID_HANDLE');
  reject(() => h1.execute.call(h2, { value: 'no' }), 'TOOL_GATEWAY_INVALID_HANDLE');
  // Re-evaluate the actual module with a fresh private identity set, not a fake.
  const resolved = require.resolve(modulePath);
  const saved = require.cache[resolved];
  let third;
  try {
    delete require.cache[resolved];
    third = require(modulePath).createToolInvocationGateway({ getActiveCatalog: () => current });
  } finally { require.cache[resolved] = saved; }
  const h3 = third.register(f.binding);
  third.seal();
  reject(() => first.execute(h3, { value: 'no' }), 'TOOL_GATEWAY_INVALID_HANDLE');
  reject(() => third.execute(h1, { value: 'no' }), 'TOOL_GATEWAY_INVALID_HANDLE');
  assert.deepEqual(f.counts, { execute: 0, reconcile: 0, verify: 0 });
});

test('R05: disabled entry and retired identity do not dispatch or revive', () => {
  const { gateway, initial, switchTo, fixtures: [f] } = setup();
  const handle = gateway.register(f.binding);
  gateway.seal();
  switchTo(null);
  reject(() => gateway.execute(handle, { value: 'no' }), 'TOOL_GATEWAY_DISABLED');
  reject(() => handle.execute({ value: 'no' }), 'TOOL_GATEWAY_DISABLED');
  assert.equal(gateway.has(f.spec.name, f.spec.version), false);
  assert.deepEqual(gateway.list(), []);
  switchTo(initial);
  reject(() => gateway.execute(handle, { value: 'no' }), 'TOOL_GATEWAY_DISABLED');
  assert.equal(f.counts.execute, 0);
});

test('R05: active version replacement rejects the old handle without version fallback', () => {
  const { gateway, switchTo, fixtures: [old] } = setup();
  const replacement = fixture(old.spec.name, '2');
  const otherCatalog = catalog([replacement]);
  const h = gateway.register(old.binding);
  gateway.seal();
  switchTo(otherCatalog);
  reject(() => h.execute({ value: 'no' }), 'TOOL_GATEWAY_VERSION_STALE');
  reject(() => gateway.execute(h, { value: 'no' }), 'TOOL_GATEWAY_VERSION_STALE');
  reject(() => gateway.get(old.spec.name, '1'), 'TOOL_GATEWAY_VERSION_STALE');
  assert.equal(gateway.get(old.spec.name, '2'), null);
  assert.equal(gateway.has(old.spec.name, '1'), false);
  assert.equal(old.counts.execute, 0);
  assert.equal(replacement.counts.execute, 0);
});

test('R05: same identity but a replaced contract object is not accepted silently', () => {
  const { gateway, switchTo, fixtures: [f] } = setup();
  const h = gateway.register(f.binding);
  gateway.seal();
  const replacement = fixture(f.spec.name, f.spec.version);
  replacement.spec.risk = replacement.tool.risk = 'high';
  switchTo(catalog([replacement]));
  reject(() => h.execute({ value: 'no' }), 'TOOL_GATEWAY_VERSION_STALE');
  assert.equal(f.counts.execute, 0);
  assert.equal(replacement.counts.execute, 0);
});

test('R05: unavailable trusted catalog fails closed, no fallback or handler', () => {
  const f = fixture();
  const initial = catalog([f]);
  let unavailable = false;
  const gateway = createToolInvocationGateway({ getActiveCatalog: () => {
    if (unavailable) throw new Error('synthetic catalog unavailable');
    return initial;
  } });
  const h = gateway.register(f.binding);
  gateway.seal();
  unavailable = true;
  reject(() => h.execute({ value: 'no' }), 'TOOL_GATEWAY_CATALOG_UNAVAILABLE');
  assert.equal(f.counts.execute, 0);
});

test('R05: a malformed catalog descriptor cannot run a getter', () => {
  let touched = 0;
  const malformed = Object.freeze({ get get() { touched++; return () => null; }, list() { return []; } });
  const gateway = createToolInvocationGateway({ getActiveCatalog: () => malformed });
  reject(() => gateway.register(fixture().binding), 'TOOL_GATEWAY_CATALOG_UNAVAILABLE');
  assert.equal(touched, 0);
});

test('R05: metadata is fixed and sourced from PR1, registration remains atomic', () => {
  const first = fixture();
  const second = fixture('synthetic.second');
  const { gateway } = setup([first, second]);
  let touched = 0;
  const trap = { name: first.spec.name, version: first.spec.version };
  Object.defineProperty(trap, 'execute', { enumerable: true, get() { touched++; return first.tool.execute; } });
  reject(() => gateway.register(trap), 'TOOL_GATEWAY_BINDING_INVALID');
  assert.equal(touched, 0);
  reject(() => gateway.register({ ...first.binding, version: '2' }), 'TOOL_GATEWAY_SPEC_NOT_FOUND');
  reject(() => gateway.register({ ...first.binding, name: 'synthetic.unknown' }), 'TOOL_GATEWAY_SPEC_NOT_FOUND');
  assert.deepEqual(gateway.list(), []);
  const h = gateway.register(first.binding);
  reject(() => gateway.register(first.binding), 'TOOL_GATEWAY_ALREADY_REGISTERED');
  const metadata = gateway.list()[0];
  assert.deepEqual(metadata, { name: first.spec.name, version: first.spec.version, effects: first.spec.effects,
    idempotency: first.spec.idempotency, capabilities: ['synthetic.read'], risk: first.spec.risk });
  assert(Object.isFrozen(gateway.list())); assert(Object.isFrozen(metadata)); assert(Object.isFrozen(metadata.capabilities));
  assert.throws(() => { metadata.capabilities.push('forged'); }, TypeError);
  first.binding.execute = () => { throw Error('replaced fixture handler must not run'); };
  first.spec.risk = 'critical'; first.spec.capabilities.push('forged');
  gateway.seal();
  reject(() => gateway.register(second.binding), 'TOOL_GATEWAY_SEALED');
  assert.deepEqual(h.execute({ value: 'original' }), { value: 'original' });
  assert.equal(first.counts.execute, 1);
  assert.equal(second.counts.execute, 0);
});

test('R05: two independent registered identities preserve metadata order; no wrong handler', () => {
  const a = fixture(), b = fixture('synthetic.second');
  const { gateway } = setup([a, b]);
  const ha = gateway.register(a.binding), hb = gateway.register(b.binding);
  gateway.seal();
  assert.deepEqual(gateway.list().map(x => x.name), [a.spec.name, b.spec.name]);
  assert.equal(gateway.get(a.spec.name, '9'), null);
  assert.equal(gateway.get('not.registered', '1'), null);
  assert.equal(gateway.has(b.spec.name, '1'), true);
  assert.deepEqual(gateway.execute(hb, { value: 'b' }), { value: 'b' });
  assert.deepEqual(gateway.execute(ha, { value: 'a' }), { value: 'a' });
  assert.equal(a.counts.execute, 1); assert.equal(b.counts.execute, 1);
});

test('OFF: production registry behavior stays identical and private fields are not re-exposed', async () => {
  const f = fixture();
  const registry = new ToolRegistry();
  assert.equal(Object.hasOwn(registry, 'tools'), false);
  assert.equal(Object.hasOwn(registry, 'executionAuthorizer'), false);
  registry.register(f.tool);
  assert.deepEqual(await registry.execute(f.spec.name, { value: 'inert' }), { value: 'inert' });
  assert.deepEqual(f.counts, { execute: 1, reconcile: 0, verify: 0 });
});
