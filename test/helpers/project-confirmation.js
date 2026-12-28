'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const AgentLoop = require('../../src/core/execution/agent-loop');
const ExecutionContext = require('../../src/core/execution/execution-context');
const { createPersistencePrincipal } = require('../../src/core/security/persistence-principal');
const Coordinator = require('../../src/core/runtime/execution-persistence-coordinator');

const tool = 'project.execute_change';
const tenantId = 'local';
const principal = createPersistencePrincipal({ tenantId, userId: 'owner', role: 'owner', sessionId: 'fixture' });
const options = { tenantId, persistencePrincipal: principal };
const plan = { intent: tool, confidence: 1, steps: [{ step: 1, tool, input: {} }] };

async function scenario(adapter, mode) {
  const db = adapter.idempotency;
  const id = 'confirm-' + mode;
  const context = new ExecutionContext({ requestId: id, input: 'test', executionId: id, tenantId, userId: 'owner' });
  context.start();
  context.setPlan(plan);
  context.transitionAgentTo('planning');
  context.transitionAgentTo('validating');
  context.transitionAgentTo('executing');
  const published = [];
  const coordinator = new Coordinator({ persistence: adapter, tenantId,
    progressHub: { publish: packet => published.push(...packet.events) } });
  await coordinator.persistExecution(context, 'insert', principal);
  const calls = { dispatch: 0, fail: 0, complete: 0 };
  let key, attemptedSave = false;
  const registry = {
    has: name => name === tool,
    get: () => ({ name: tool, retryable: false }),
    execute: async (name, input, c) => {
      calls.dispatch++;
      key = c.operationId;
      if (mode === 'missing' || mode === 'fail_missing') assert.equal(await db.delete(key, options), true);
      if (mode === 'replaced') {
        const old = await db.findByKey(key, options);
        await db.delete(key, options);
        await db.begin({ ...old, ...options });
      }
      if (mode === 'winner_failed') await db.fail(key, new Error('another writer'), options);
      if (mode === 'winner_completed') await db.complete(key, { status: 'other' }, options);
      if (mode === 'unknown') return { status: 'unknown' };
      if (mode === 'fail_missing' || mode === 'tool_error') throw Error('tool failure');
      return { status: 'verified', verification: { status: 'passed', failed: 0 },
        projectOutcome: { kind: 'verified', receiptRef: crypto.createHash('sha256').update(tenantId + '\0' + key).digest('hex') } };
    }
  };
  const repo = {
    findByKey: (...args) => db.findByKey(...args),
    begin: args => db.begin(args),
    delete: (...args) => db.delete(...args),
    complete: (...args) => {
      calls.complete++;
      if (mode === 'reject') throw Error('write error');
      const result = db.complete(...args);
      if (mode === 'lost') {
        const lost = () => { throw Error('lost reply'); };
        return result?.then ? result.then(lost) : lost();
      }
      if (mode === 'wrong_id') return Promise.resolve(result).then(row => ({ ...row, id: crypto.randomUUID() }));
      return result;
    },
    fail: (...args) => { calls.fail++; return db.fail(...args); }
  };
  const loop = new AgentLoop({ toolRegistry: registry, idempotencyRepository: repo });
  const runtimeContext = { ...options, planRevision: 1, onCheckpoint: async ({ reason, candidate }) => {
    if (reason === 'step_started') {
      key = context.steps[0].operationId;
      if (mode === 'empty_start') return null;
      if (mode === 'start') throw Error('lost start');
    } else {
      if (mode === 'before_publish') await db.delete(key, options);
      if (mode === 'aggregate_failure') {
        const original = adapter.checkpoints.save;
        adapter.checkpoints.save = () => { attemptedSave = true; throw Error('save failed'); };
        try { return await coordinator.checkpoint(candidate || context, 'update', reason, principal); }
        finally { adapter.checkpoints.save = original; }
      }
      if (mode === 'sync_failure') {
        const fs = require('node:fs');
        const original = fs.fsyncSync;
        fs.fsyncSync = fd => {
          if (fs.fstatSync(fd).isDirectory() && fs.existsSync(adapter.aggregateJournalPath) &&
              JSON.parse(fs.readFileSync(adapter.aggregateJournalPath, 'utf8')).state === 'committed') {
            attemptedSave = true;
            throw Object.assign(Error('sync failed'), { code: 'EINVAL' });
          }
          return original(fd);
        };
        try { return await coordinator.checkpoint(candidate, 'update', reason, principal); }
        finally { fs.fsyncSync = original; }
      }
      if (mode === 'stale_checkpoint') {
        const prior = (await adapter.checkpoints.findLatest(id, options)).snapshot;
        prior.steps[0].startedAt = '2000-01-01T00:00:00.000Z';
        await adapter.checkpoints.save(prior, options);
      }
      if (mode === 'lost_aggregate') {
        await coordinator.checkpoint(candidate, 'update', reason, principal);
        throw Error('lost aggregate reply');
      }
      if (mode === 'late') throw Error('checkpoint error');
      if (mode === 'empty') return null;
    }
    return coordinator.checkpoint(candidate || context, 'update', reason, principal);
  } };
  let response, error;
  try { response = await loop.run({ plan, context, runtimeContext }); }
  catch (e) { error = e; }
  const row = await db.findByKey(key, options);
  const snapshot = await adapter.executions.findById(id, options);
  const events = context.events.map(e => e.type);
  assert.equal(calls.dispatch, ['start', 'empty_start'].includes(mode) ? 0 : 1);
  if (mode === 'aggregate_failure' || mode === 'sync_failure') assert.equal(attemptedSave, true);
  if (mode === 'replaced') assert.equal(row.status, 'running');
  if (mode === 'ok' || mode === 'terminal') {
    assert.ifError(error);
    assert.equal(response.status, 'done');
    assert.equal(row.status, 'completed');
    assert.equal(snapshot.steps[0].status, 'completed');
    assert.equal(events.filter(e => e === 'idempotency.completed').length, 1);
    if (mode === 'terminal') {
      const { completeProjectRequest } = require('../../src/core/execution/project-confirmation');
      context.transitionAgentTo('observing');
      context.transitionAgentTo('evaluating');
      const terminal = await completeProjectRequest(context, coordinator, principal);
      assert.equal(terminal.status, 'completed');
      assert.equal((await adapter.checkpoints.findLatest(id, options)).snapshot.status, 'completed');
    }
    return;
  }
  assert.equal(response, undefined);
  assert.ok(error?.recoveryRequired, String(error));
  assert.equal(error.retryable, false);
  assert.equal(error.code, mode.startsWith('winner_') || ['wrong_id', 'replaced', 'stale_checkpoint'].includes(mode)
    ? 'IDEMPOTENCY_TERMINAL_CONFLICT' : 'STATUS_UNCONFIRMED');
  assert.equal(calls.fail, 0, 'unproven effect must never be marked failed');
  assert.ok(!published.some(e => e.type === 'execution.step.completed'));
  assert.equal(context.steps.some(step => step.status === 'completed'), false);
  assert.equal(snapshot.steps.some(step => step.status === 'completed'), ['sync_failure', 'lost_aggregate'].includes(mode));
  assert.equal(context.metadata.projectOutcome, undefined);
  assert.equal(context.observations.some(o => o.success), false);
  for (const event of ['execution.step.completed', 'idempotency.completed', 'idempotency.failed']) {
    assert.equal(events.includes(event), false, event);
  }
  if (mode === 'late' || mode === 'lost') {
    const saved = await adapter.checkpoints.findLatest(id, options);
    const restored = ExecutionContext.restore(saved.snapshot);
    const resumed = await loop.run({ plan, context: restored, runtimeContext: {
      ...options, planRevision: 1, onCheckpoint: ({ candidate, reason }) =>
        coordinator.checkpoint(candidate, 'update', reason, principal)
    } });
    assert.equal(resumed.status, 'done');
    assert.equal(restored.steps.length, 1);
    assert.equal(calls.dispatch, 1);
    assert.equal(calls.complete, 1);
    const durable = await adapter.events.findByExecutionId(id, options);
    assert.equal(durable.filter(e => e.type === 'execution.step.completed').length, 1);
  }
  if (['start', 'reject', 'tool_error', 'unknown'].includes(mode)) assert.equal(row.status, 'running');
  if (['late', 'lost', 'empty', 'wrong_id'].includes(mode)) assert.equal(row.status, 'completed');
  if (mode === 'winner_failed') assert.equal(row.status, 'failed');
  if (mode === 'winner_completed') assert.deepEqual(row.result, { status: 'other' });
}
async function cases(t, adapter) {
  if (adapter.aggregateJournalPath) await t.test('sync_failure', () => scenario(adapter, 'sync_failure'));
  for (const mode of ['ok', 'missing', 'fail_missing', 'reject', 'lost', 'late', 'winner_failed',
    'winner_completed', 'wrong_id', 'empty', 'start', 'aggregate_failure', 'replaced', 'empty_start', 'before_publish',
    'unknown', 'tool_error', 'lost_aggregate', 'terminal', 'stale_checkpoint']) await t.test(mode, () => scenario(adapter, mode));
}
module.exports = { cases, options };
