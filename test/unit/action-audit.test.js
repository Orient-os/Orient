'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { randomUUID } = require('node:crypto');
const ToolRegistry = require('../../src/core/tools/tool.registry');
const RetryPolicy = require('../../src/core/execution/policy/retry-policy');
const ApprovalService = require('../../src/core/agent/approval/approval-service');
const { applyEventDataPolicy } = require('../../src/core/security/event-data-policy');
const MissionEventProjection = require('../../src/core/workflow/mission-event-projection');
const createServer = require('../../src/interfaces/http/server');

const run = promisify(execFile);
const privateText = 'private user text and file contents';

async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'orient-action-audit-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return path.join(directory, 'actions.jsonl');
}

function ledger(file) {
  const ActionAuditLedger = require('../../src/infrastructure/security/action-audit-ledger');
  return new ActionAuditLedger(file);
}

test('action ledger appends across restart and verifies and exports an intact chain', async t => {
  const file = await fixture(t);
  const actionId = randomUUID();
  assert.deepEqual(await ledger(file).verify(), { ok: false, sequence: 1, reason: 'LEDGER_MISSING' });
  await ledger(file).record({ type: 'action.started', actionId, tool: 'project.audit', input: privateText });
  const restarted = ledger(file);
  await restarted.record({ type: 'action.succeeded', actionId, tool: 'project.audit', output: privateText });
  assert.deepEqual(await restarted.verify(), { ok: true, records: 2 });
  const raw = await restarted.export();
  assert.equal(raw, await fs.readFile(file, 'utf8'));
  assert.doesNotMatch(raw, /private user text/);
  assert.deepEqual((await restarted.listRecent()).map(row => row.sequence), [2, 1]);

  const lines = raw.trimEnd().split('\n');
  const record = JSON.parse(lines[1]);
  lines[1] = JSON.stringify({ ...record, tool: 'project.changed' });
  await fs.writeFile(file, lines.join('\n') + '\n');
  assert.deepEqual(await restarted.verify(), { ok: false, sequence: 2, reason: 'HASH_MISMATCH' });
  await assert.rejects(() => restarted.export(), { code: 'ACTION_AUDIT_INTEGRITY_FAILED' });
  await assert.rejects(() => restarted.record({ type: 'action.failed', actionId, tool: 'project.audit' }));
});

test('audit rotates at a byte limit without restarting sequences or losing archived entries', async t => {
  const file = await fixture(t);
  const ActionAuditLedger = require('../../src/infrastructure/security/action-audit-ledger');
  const first = new ActionAuditLedger(file, { segmentBytes: 400 });
  await first.record({ type: 'action.started' });
  const restarted = new ActionAuditLedger(file, { segmentBytes: 400 });
  await restarted.record({ type: 'action.succeeded' });
  await restarted.record({ type: 'action.started' });

  const archive = file + '.part-1';
  const original = await fs.readFile(archive, 'utf8');
  assert.equal(JSON.parse(original.trim()).sequence, 1);
  assert.deepEqual((await restarted.listRecent()).map(row => row.sequence), [3, 2, 1]);
  assert.equal((await restarted.export()).trim().split('\n').length, 3);

  const rename = fs.rename;
  const interrupted = t.mock.method(fs, 'rename', async (from, to) => {
    if (from === file && to === file + '.part-3') {
      throw Object.assign(new Error('interrupted before rename'), { code: 'EIO' });
    }
    return rename(from, to);
  });
  await assert.rejects(restarted.record({ type: 'action.failed' }), { code: 'EIO' });
  interrupted.mock.restore();
  assert.deepEqual(await restarted.verify(), { ok: true, records: 3 });
  assert.equal((await restarted.record({ type: 'action.failed' })).sequence, 4);
  await fs.writeFile(archive, original.replace('action.started', 'action.denied'));
  assert.deepEqual(await restarted.verify(), { ok: false, sequence: 1, reason: 'HASH_MISMATCH' });
});

test('an independently saved checkpoint detects a truncated tail or a replacement chain', async t => {
  const file = await fixture(t);
  const audit = ledger(file);
  await audit.record({ type: 'action.started' });
  await audit.record({ type: 'action.succeeded' });
  const command = path.resolve(__dirname, '../../bin/orient-action-audit.js');
  const checkpoint = await run(process.execPath, [command, 'checkpoint', file]);
  const checkpointFile = path.join(path.dirname(file), 'external-checkpoint.json');
  await fs.writeFile(checkpointFile, checkpoint.stdout);
  const verifyArgs = [command, 'verify', file, '--checkpoint', checkpointFile];
  await audit.record({ type: 'action.started' });
  assert.equal(JSON.parse((await run(process.execPath, verifyArgs)).stdout).records, 3);

  const [first] = (await audit.export()).split('\n');
  await fs.writeFile(file, first + '\n');
  await assert.rejects(() => run(process.execPath, verifyArgs), error => {
    assert.deepEqual(JSON.parse(error.stdout), { ok: false, sequence: 2, reason: 'CHECKPOINT_RECORD_MISSING' });
    return error.code === 1;
  });

  await fs.unlink(file);
  await assert.rejects(() => run(process.execPath, verifyArgs), error => {
    assert.deepEqual(JSON.parse(error.stdout), { ok: false, sequence: 1, reason: 'CHECKPOINT_RECORD_MISSING' });
    return error.code === 1;
  });
  await audit.record({ type: 'action.failed' });
  await audit.record({ type: 'action.denied' });
  await assert.rejects(() => run(process.execPath, verifyArgs), error => {
    assert.deepEqual(JSON.parse(error.stdout), { ok: false, sequence: 2, reason: 'CHECKPOINT_HASH_MISMATCH' });
    return error.code === 1;
  });
});

test('audit command reports the first invalid record and exports verified records', async t => {
  const file = await fixture(t);
  await fs.writeFile(file, '\n', { mode: 0o600 });
  const command = path.resolve(__dirname, '../../bin/orient-action-audit.js');
  await assert.rejects(() => run(process.execPath, [command, 'verify', file]), error => {
    assert.deepEqual(JSON.parse(error.stdout), { ok: false, sequence: 1, reason: 'INVALID_RECORD' });
    return error.code === 1;
  });
  await fs.unlink(file);
  await ledger(file).record({ type: 'action.started', actionId: randomUUID(), tool: 'project.audit' });
  const verified = await run(process.execPath, [command, 'verify', file]);
  assert.deepEqual(JSON.parse(verified.stdout), { ok: true, records: 1 });
  assert.equal((await run(process.execPath, [command, 'export', file])).stdout, await fs.readFile(file, 'utf8'));
});

test('an audit prewrite failure blocks both registered and direct high-risk tool execution', async () => {
  let executed = 0;
  const registry = new ToolRegistry({ actionAudit: { async record() { throw new Error(privateText); } } });
  const tool = registry.register({
    name: 'project.write', risk: 'high', effects: 'local_mutation',
    execute() { executed++; }
  });
  await assert.rejects(() => registry.execute(tool.name, { input: privateText }), { code: 'ACTION_AUDIT_UNAVAILABLE' });
  await assert.rejects(() => tool.execute({ input: privateText }), { code: 'ACTION_AUDIT_UNAVAILABLE' });
  assert.equal(executed, 0);
});

test('registry and approval events retain outcomes but omit request data and credentials', async () => {
  const events = [];
  const actionAudit = { async record(event) { events.push(event); } };
  const registry = new ToolRegistry({ actionAudit });
  const tool = registry.register({
    name: 'project.write', effects: 'local_mutation',
    execute(input) { if (input.fail) throw new Error(privateText); return privateText; }
  });
  assert.equal(await registry.execute(tool.name, { content: privateText }), privateText);
  await assert.rejects(() => registry.execute(tool.name, { fail: true }), /private user text/);
  registry.requireAuthorization();
  await assert.rejects(() => registry.execute(tool.name, { content: privateText }), { code: 'TOOL_EXECUTION_AUTHORIZATION_REQUIRED' });

  const approvals = new ApprovalService({ actionAudit, decisionAuthorizer: async () => true });
  const request = await approvals.issue({ executionId: privateText, step: 1, tool: tool.name, capability: 'write' });
  await approvals.decide({ approvalId: request.approvalId, executionId: privateText, decision: 'approved', actorId: privateText });
  assert.deepEqual(events.map(event => event.type), [
    'action.started', 'action.succeeded', 'action.started', 'action.failed',
    'action.denied', 'approval.requested', 'approval.granted'
  ]);
  assert.equal(events[0].actionId, events[1].actionId);
  assert.doesNotMatch(JSON.stringify(events), /private user text/);
});

test('owner action-audit read rejects unauthenticated calls and provides the authenticated view', async t => {
  const server = createServer({
    ownerAuth: { enabled: true, authenticate: token => token === 'valid' ? { sessionId: 'owner' } : null },
    actionAudit: {
      async listRecent() { return [{ sequence: 1, type: 'action.started' }]; },
      async export() { return '{"sequence":1,"type":"action.started"}\n'; }
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = 'http://127.0.0.1:' + server.address().port + '/owner/action-audit';
  assert.equal((await fetch(url)).status, 401);
  const response = await fetch(url, { headers: { cookie: 'orient_owner_session=valid' } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual((await response.json()).events, [{ sequence: 1, type: 'action.started' }]);
  assert.equal((await fetch(url + '/export')).status, 401);
  const exported = await fetch(url + '/export', { headers: { cookie: 'orient_owner_session=valid' } });
  assert.equal(exported.status, 200);
  assert.match(exported.headers.get('content-disposition'), /attachment/);
  assert.equal((await exported.text()).split('\n').filter(Boolean).length, 1);
});

test('event text minimization preserves workflow replay inputs and machine diagnostics', () => {
  for (const [type, data] of [
    ['goal.created', { id: 'goal-1', input: privateText, metadata: { secret: privateText } }],
    ['memory.created', { memoryId: 'memory-1', content: privateText, metadata: { secret: privateText } }],
    ['execution.failed', { code: 'TOOL_TIMEOUT', message: privateText }]
  ]) {
    assert.doesNotMatch(JSON.stringify(applyEventDataPolicy(type, data)), /private user text/);
  }
  assert.equal(applyEventDataPolicy('execution.failed', { code: 'TOOL_TIMEOUT', message: privateText }).code, 'TOOL_TIMEOUT');

  const input = { useful: 'required for replay' };
  const data = applyEventDataPolicy('workflow.created', {
    workflowId: 'workflow-1', input,
    definition: { id: 'workflow-1', version: 1, name: 'Workflow 1', steps: [{ id: 'work', tool: 'project.audit' }] }
  });
  const failed = applyEventDataPolicy('workflow.step.failed', {
    stepId: 'work', error: { message: privateText, code: 'TOOL_TIMEOUT' }
  });
  assert.doesNotMatch(JSON.stringify(failed), /private user text/);
  const projected = new MissionEventProjection().rebuild([
    { id: 'event-1', aggregateId: 'workflow-1', sequence: 1, type: 'workflow.created', data },
    { id: 'event-2', aggregateId: 'workflow-1', sequence: 2, type: 'workflow.step.running', data: { stepId: 'work' } },
    { id: 'event-3', aggregateId: 'workflow-1', sequence: 3, type: 'workflow.step.failed', data: failed }
  ]);
  assert.deepEqual(projected.input, input);
  assert.equal(projected.steps.work.error.code, 'TOOL_TIMEOUT');
});

test('storage capacity and competing writers fail closed without modifying retained evidence', async t => {
  const file = await fixture(t);
  const audit = ledger(file);
  const started = { type: 'action.started', actionId: randomUUID(), tool: 'project.write' };
  await audit.record(started);
  const saved = await audit.export();
  await fs.writeFile(file + '.lock', 'operator recovery marker', { mode: 0o600, flag: 'wx' });
  await assert.rejects(() => audit.record(started), { code: 'EEXIST' });
  assert.equal(await fs.readFile(file, 'utf8'), saved);
  await fs.unlink(file + '.lock');
  await fs.truncate(file, 16 * 1024 * 1024 + 1);
  await assert.rejects(() => audit.record(started), { code: 'ACTION_AUDIT_CAPACITY' });
  assert.equal((await fs.stat(file)).size, 16 * 1024 * 1024 + 1);
});

test('a final audit write failure cannot turn a completed mutation into a retryable error', async () => {
  let attempts = 0;
  let executed = 0;
  const registry = new ToolRegistry({
    actionAudit: { async record() { if (++attempts > 1) throw new Error(privateText); } }
  });
  registry.register({ name: 'project.write', effects: 'local_mutation', execute: () => ++executed });
  assert.equal(await registry.execute('project.write'), 1);
  await assert.rejects(() => registry.execute('project.write'), { code: 'ACTION_AUDIT_UNAVAILABLE' });
  assert.equal(executed, 1);
});


test('audit unavailability is a hard stop for retryable, idempotent high-risk actions', () => {
  const error = Object.assign(new Error('Action audit is unavailable'), {
    code: 'ACTION_AUDIT_UNAVAILABLE', status: 503
  });
  const retry = new RetryPolicy({ maxAttempts: 2 });
  assert.equal(retry.canRetry({
    attempt: 1, error, tool: { effects: 'local_mutation', idempotency: 'idempotent', retryable: true }
  }).allowed, false);
});

test('Runtime stores its audit outside the workspace that agents can edit', async t => {
  const project = path.dirname(await fixture(t));
  const separate = path.dirname(await fixture(t));
  const ActionAuditLedger = require('../../src/infrastructure/security/action-audit-ledger');
  const options = { projectRoot: project, ownerDataRoot: path.join(project, 'data') };
  assert.throws(() => ActionAuditLedger.runtimeFile({ ...options, directory: path.join(project, 'audit') }),
    { code: 'ACTION_AUDIT_INSIDE_WORKSPACE' });
  const file = ActionAuditLedger.runtimeFile({ ...options, directory: separate });
  assert.equal(path.dirname(path.dirname(file)), separate);
  assert.equal(path.basename(file), 'agent-actions.jsonl');
  const alias = path.join(separate, 'alias');
  await fs.symlink(project, alias, 'dir');
  assert.throws(() => ActionAuditLedger.runtimeFile({ ...options, directory: alias }),
    { code: 'ACTION_AUDIT_INSIDE_WORKSPACE' });
});

test('append reuses a verified tail and rescans after another writer or archive modification', async t => {
  const file = await fixture(t);
  const ActionAuditLedger = require('../../src/infrastructure/security/action-audit-ledger');
  const audit = new ActionAuditLedger(file, { segmentBytes: 400 });
  await audit.record({ type: 'action.started' });
  await audit.record({ type: 'action.succeeded' });
  const open = fs.open;
  let reads = 0;
  t.mock.method(fs, 'open', async (name, flags, ...rest) => {
    if (String(name).startsWith(file) && typeof flags === 'number' && (flags & 3) === 0) reads++;
    return open(name, flags, ...rest);
  });
  assert.equal((await audit.record({ type: 'action.started' })).sequence, 3);
  assert.equal(reads, 0);
  await new ActionAuditLedger(file, { segmentBytes: 400 }).record({ type: 'action.failed' });
  const next = await audit.record({ type: 'action.started' });
  assert.equal(next.sequence, 5);
  assert.ok(reads > 0);
  const archive = file + '.part-1';
  const original = await fs.readFile(archive, 'utf8');
  await fs.writeFile(archive, original.replace('action.started', 'action.denied'));
  await assert.rejects(audit.record({ type: 'action.failed' }), { code: 'ACTION_AUDIT_INTEGRITY_FAILED' });
});

test('unrelated segment names do not participate in chain verification', async t => {
  const file = await fixture(t);
  const ActionAuditLedger = require('../../src/infrastructure/security/action-audit-ledger');
  const audit = new ActionAuditLedger(file, { segmentBytes: 400 });
  await audit.record({ type: 'action.started' });
  await fs.writeFile(file + '.segment-notes', 'operator notes', { mode: 0o600 });
  assert.equal((await audit.record({ type: 'action.succeeded' })).sequence, 2);
  assert.deepEqual(await audit.verify(), { ok: true, records: 2 });
});

test('the total byte cap blocks further appends without dropping retained records', async t => {
  const file = await fixture(t);
  const ActionAuditLedger = require('../../src/infrastructure/security/action-audit-ledger');
  const audit = new ActionAuditLedger(file, { segmentBytes: 400, maxLedgerBytes: 650 });
  await audit.record({ type: 'action.started' });
  await audit.record({ type: 'action.succeeded' });
  const before = await audit.export();
  await assert.rejects(audit.record({ type: 'action.started' }), { code: 'ACTION_AUDIT_CAPACITY' });
  assert.equal(await audit.export(), before);
  assert.deepEqual(await audit.verify(), { ok: true, records: 2 });
});

test('verification fails after the latest archived part is renamed with no active file', async t => {
  const file = await fixture(t);
  const ActionAuditLedger = require('../../src/infrastructure/security/action-audit-ledger');
  const audit = new ActionAuditLedger(file, { segmentBytes: 400 });
  const event = { type: 'action.started' };
  await audit.record(event);
  await audit.record(event);
  // Interrupt append after rotation seals the active file.
  const open = fs.open;
  const interrupted = t.mock.method(fs, 'open', async (name, flags, ...args) => {
    if (name === file && typeof flags === 'number' && (flags & 3) === 1) {
      throw Object.assign(new Error('interrupted rotation'), { code: 'EIO' });
    }
    return open(name, flags, ...args);
  });
  await assert.rejects(audit.record(event), { code: 'EIO' });
  interrupted.mock.restore();
  assert.deepEqual(await audit.verify(), { ok: true, records: 2 });
  const names = await fs.readdir(path.dirname(file));
  const archives = names.filter(name => /(?:\.segment-|\.part-)[0-9]+$/.test(name)).sort();
  assert.equal(archives.length, 2);
  await fs.rename(path.join(path.dirname(file), archives.at(-1)), file + '.segment-renamed');
  const restarted = new ActionAuditLedger(file, { segmentBytes: 400 });
  assert.deepEqual(await restarted.verify(), { ok: false, sequence: 2, reason: 'SEGMENT_MISSING' });
  await assert.rejects(restarted.record(event), { code: 'ACTION_AUDIT_INTEGRITY_FAILED' });
});


test('part suffixes are contiguous ordinals independent of the last record sequence', async t => {
  const file = await fixture(t);
  const ActionAuditLedger = require('../../src/infrastructure/security/action-audit-ledger');
  const audit = new ActionAuditLedger(file, { segmentBytes: 700 });
  for (let i = 0; i < 5; i++) await audit.record({ type: 'action.started' });
  const names = await fs.readdir(path.dirname(file));
  assert.deepEqual(names.filter(name => name.includes('.part-')).sort(), ['actions.jsonl.part-1', 'actions.jsonl.part-2']);
  assert.equal((await fs.readFile(file + '.part-1', 'utf8')).trim().split('\n').length, 2);
  await fs.rename(file + '.part-1', file + '.part-retired');
  assert.deepEqual(await audit.verify(), { ok: false, sequence: 1, reason: 'SEGMENT_MISSING' });
});

test('verified legacy archives are preserved and registered before new numbered parts', async t => {
  const file = await fixture(t);
  const ActionAuditLedger = require('../../src/infrastructure/security/action-audit-ledger');
  const event = { type: 'action.started' };
  const initial = new ActionAuditLedger(file, { segmentBytes: 700 });
  for (let i = 0; i < 3; i++) await initial.record(event);
  const legacy = file + '.segment-2';
  await fs.rename(file + '.part-1', legacy);
  await fs.unlink(file + '.segments');

  const updated = new ActionAuditLedger(file, { segmentBytes: 700 });
  assert.deepEqual(await updated.verify(), { ok: true, records: 3 });
  await updated.record(event);
  await updated.record(event);
  assert.deepEqual(await updated.verify(), { ok: true, records: 5 });
  assert.ok(await fs.stat(file + '.part-1'));
  await fs.rename(legacy, file + '.segment-retired');
  assert.deepEqual(await updated.verify(), { ok: false, sequence: 1, reason: 'SEGMENT_MISSING' });
});
