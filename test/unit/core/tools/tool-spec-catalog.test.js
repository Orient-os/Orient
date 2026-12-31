'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const CapabilityRegistry = require('../../../../src/core/agent/capability/capability-registry');
const registerDefaultCapabilities = require('../../../../src/core/agent/capability/default-capabilities');

const { createToolSpecCatalog } = require('../../../../src/core/tools/tool-spec');

function fixture() {
  return {
    name: 'workspace.read', version: '1', effects: 'read_only', idempotency: 'idempotent',
    capabilities: ['workspace.read'], risk: 'low',
    input: { type: 'object', properties: { path: { type: 'string', minLength: 1, maxLength: 512 } }, required: ['path'], additionalProperties: false },
    output: { type: 'object', properties: { content: { type: 'string', maxLength: 30000 } }, required: ['content'], additionalProperties: false },
    limits: { maxInputBytes: 4096, maxOutputBytes: 131072, maxDepth: 8, maxItems: 200, timeoutMs: 10000 },
    scope: { resource: 'workspace', access: 'read' },
    cancellation: { beforeExecute: true, midExecute: false },
    audit: { matchMetadata: 'optional' }, verification: { kind: 'none' }
  };
}

function registered(spec = fixture(), changes = {}) {
  return { spec, tool: { name: 'workspace.read', effects: 'read_only', idempotency: 'idempotent',
    capabilities: ['workspace.read'], risk: 'low', execute() { throw Error('catalog must not execute a tool'); }, ...changes } };
}
function catalog(entries) {
  return createToolSpecCatalog(entries, registerDefaultCapabilities(new CapabilityRegistry()));
}
function refused(entries) {
  assert.throws(() => catalog(entries), { code: 'TOOL_SPEC_INVALID' });
}

test('R01: missing contract is denied, not silently registered', () => refused([registered(null)]));
test('R01: every required field is enforced', () => {
  for (const field of Object.keys(fixture())) {
    const spec = fixture();
    delete spec[field];
    refused([registered(spec)]);
  }
});
test('R01: unknown or invalid contract version is rejected and lookup is pinned', () => {
  refused([registered({ ...fixture(), version: '0' })]);
  refused([registered({ ...fixture(), version: 'next' })]);
  const c = catalog([registered()]);
  assert.equal(c.get('workspace.read', '1').version, '1');
  assert.equal(c.get('workspace.read', '2'), null);
});
test('R01: unknown capability is rejected even when handler and definition agree', () => {
  refused([registered({ ...fixture(), capabilities: ['workspace.unregistered'] }, { capabilities: ['workspace.unregistered'] })]);
});
test('R01: mismatch in handler identity or capability set is refused', () => {
  refused([registered(fixture(), { name: 'workspace.list' })]);
  refused([registered(fixture(), { capabilities: ['workspace.read', 'workspace.write'] })]);
  refused([registered(fixture(), { risk: 'high' })]);
  refused([registered(fixture(), { effects: 'mixed' })]);
});
test('R01: duplicate identities and two versions of one active tool fail', () => {
  refused([registered(), registered()]);
  refused([registered(), registered({ ...fixture(), version: '2' })]);
});
test('R01: unknown effect is not silently classified as executable', () => {
  refused([registered({ ...fixture(), effects: 'unknown' }, { effects: 'unknown' })]);
});
test('R01: a reconcilable tool requires a matching reconciliation handler', () => {
  refused([registered({ ...fixture(), idempotency: 'reconcilable' }, { idempotency: 'reconcilable' })]);
});
test('R01: schema must be closed, bounded and internally consistent', () => {
  for (const change of [
    spec => { spec.input.additionalProperties = true; },
    spec => { spec.input.required.push('absent'); },
    spec => { spec.input.properties.path.maxLength = 0; },
    spec => { spec.input.properties.path.type = 'expression'; },
    spec => { spec.output.properties.content.maxLength = 2000000; },
    spec => { spec.limits.maxInputBytes = 0; },
    spec => { spec.limits.timeoutMs = Infinity; },
    spec => { spec.scope.access = 'write'; },
    spec => { spec.audit.input = true; }
  ]) {
    const spec = fixture(); change(spec); refused([registered(spec)]);
  }
});
test('R01: contract descriptors cannot execute getters or contain live values', () => {
  let touched = 0;
  const spec = fixture();
  Object.defineProperty(spec.input.properties, 'trap', { enumerable: true, get() { touched++; return {}; } });
  refused([registered(spec)]);
  assert.equal(touched, 0);
  refused([registered({ ...fixture(), unexpected: () => {} })]);
});
test('R01: original and nested data mutations cannot change the catalog snapshot', () => {
  const input = fixture();
  const tool = registered(input);
  const c = catalog([tool]);
  input.capabilities.push('workspace.write');
  input.input.properties.path.maxLength = 999999;
  input.name = 'workspace.list';
  tool.tool.risk = 'critical';
  const stored = c.get('workspace.read', '1');
  assert.equal(stored.name, 'workspace.read');
  assert.deepEqual(stored.capabilities, ['workspace.read']);
  assert.equal(stored.input.properties.path.maxLength, 512);
  assert.equal(stored.risk, 'low');
  assert(Object.isFrozen(stored));
  assert(Object.isFrozen(stored.input.properties.path));
  assert.throws(() => { stored.input.properties.path.maxLength = 1; }, TypeError);
});
test('R01: catalog returns metadata only and keeps one stable active entry', () => {
  const c = catalog([registered()]);
  const stored = c.get('workspace.read', '1');
  assert.equal(stored.execute, undefined);
  assert.equal(stored.reconcile, undefined);
  assert.equal(c.list().length, 1);
  assert.equal(c.get('workspace.unknown', '1'), null);
  assert(Object.isFrozen(c.list()));
});

test('the extracted workspace.read pilot is metadata-only and matches the current factory binding', () => {
  const spec = require('../../../../src/core/tools/workspace-read-spec');
  const createWorkspaceTools = require('../../../../src/application/tools/workspace.tools');
  const tool = createWorkspaceTools({ workspace: {}, policy: {} }).find(tool => tool.name === spec.name);
  const c = catalog([{ spec, tool }]);
  const stored = c.get(spec.name, spec.version);
  assert.equal(stored.scope.resource, 'workspace');
  assert.equal(stored.scope.access, 'read');
  assert.equal(stored.input.properties.path.maxLength, 512);
  assert.equal(stored.limits.maxInputBytes, 1024);
  assert.equal(stored.output.properties.content.maxLength, 30000);
  assert.equal(stored.limits.maxOutputBytes, 131072);
  assert.equal(stored.execute, undefined);
  assert.equal(stored.scope.root, undefined);
  assert.equal(stored.scope.rootDigest, undefined);
});

test('OFF: importing the definitions leaves the existing ToolRegistry registration and list shape unchanged', async () => {
  const ToolRegistry = require('../../../../src/core/tools/tool.registry');
  const r = new ToolRegistry();
  r.register({ name: 'test.echo', execute: input => input, effects: 'read_only',
    idempotency: 'idempotent', capabilities: [] });
  assert.equal(await r.execute('test.echo', 'legacy'), 'legacy');
  assert.deepEqual(r.list(), [{ name: 'test.echo', description: undefined, capabilities: [],
    risk: null, effects: 'read_only', idempotency: 'idempotent', sandbox: null }]);
});
