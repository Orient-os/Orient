'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const { createPersistencePrincipal } = require('../../src/core/security/persistence-principal');
const { createReservationReader } = require('../../src/infrastructure/execution/project-reservation-reader');

const digest = value => createHash('sha256').update(value).digest('hex');
const result = { status: 'verified', verification: { failed: 0, passed: [1, 2] } };

async function setup(t, open) {
  const tenantId = 'tenant';
  const userId = 'owner';
  const step = { executionId: 'job', planRevision: 2, step: 1, tool: 'project.execute_change' };
  const input = { proposals: [{ action: 'create', path: 'example', content: 'sample' }] };
  const operationId = digest(JSON.stringify({ tenantId, ...step, input }));
  const scope = { ...step, tenantId, operationId, userId,
    workspaceId: digest('/workspace'), changeSetHash: digest(JSON.stringify(input.proposals)) };
  const principal = createPersistencePrincipal({ tenantId, userId, role: 'owner', sessionId: 'session' });
  const context = {
    session: { authorized: true, tenantId, userId },
    execution: { tenantId, userId, executionId: step.executionId, planRevision: step.planRevision },
    plan: { ...step, workspaceRoot: '/workspace', input },
    attempt: { ...step, operationId, resolvedInput: structuredClone(input) }
  };
  const generation = { storeId: 'runtime', epoch: randomUUID(), ready: true };
  const store = await open(t, generation, scope);
  const key = Object.freeze({ operationId, tenantId });
  const reader = createReservationReader({ principal, scope, storeId: generation.storeId,
    readGeneration: () => generation, currentSource: () => store.source });
  const options = { principal, context, source: store.source, attemptId: 'attempt-1',
    executorId: 'executor-1', authorize: store.authorize };
  const writer = extra => {
    const { createReservationWriter } = require('../../src/infrastructure/execution/project-reservation-writer');
    return createReservationWriter({ ...options, ...extra });
  };
  const row = () => store.repo.findByKey(operationId, { tenantId, persistencePrincipal: principal });
  return { ...store, options, generation, key, scope, writer, row, read: () => reader(key) };
}

function cases(label, open) {
  const check = (title, fn) => test(label + ' writer / ' + title, async t => fn(await setup(t, open), t));

  check('a fresh claim is readable without a synthetic revision', async f => {
    const w = f.writer();
    const first = await w.begin();
    assert.equal(first.kind, 'created');
    const row = await f.row();
    assert.equal(row.revision, 1);
    assert.equal(row.owner.attemptId, 'attempt-1');
    assert.equal(row.owner.authority, 1);
    assert.equal(row.phase, 'reserved');
    assert.equal((await f.read()).stamp, 'r1:' + f.generation.epoch + ':' + row.id + ':1');
    assert.ok(Object.isFrozen(first.claim));
    assert.equal(JSON.stringify(first.claim), '{}');
    assert.deepEqual(await f.writer().begin(), { kind: 'exists' });
    assert.equal((await w.dispatch({ ...first.claim })).kind, 'denied');
    assert.equal((await w.complete(first.claim, result)).kind, 'conflict');
    assert.equal((await f.row()).revision, 1);
    assert.equal(w.delete, undefined);
    assert.equal(w.clear, undefined);
  });

  check('one creator, one dispatch, one terminal winner, stable replay', async f => {
    const writers = [f.writer(), f.writer()];
    const starts = await Promise.all(writers.map(w => w.begin()));
    assert.deepEqual(starts.map(x => x.kind).sort(), ['created', 'exists']);
    const i = starts.findIndex(x => x.kind === 'created');
    const w = writers[i];
    const first = starts[i].claim;
    const sent = await w.dispatch(first);
    assert.equal(sent.kind, 'committed');
    assert.equal((await w.dispatch(first)).kind, 'conflict');
    assert.equal((await w.cancel(first)).kind, 'conflict');
    assert.ok((await f.read()).stamp.endsWith(':2'));
    const outcomes = await Promise.all([w.complete(sent.claim, result), w.fail(sent.claim, 'TOOL_FAILED')]);
    assert.deepEqual(outcomes.map(x => x.kind).sort(), ['committed', 'conflict']);
    const terminal = await f.row();
    assert.equal(terminal.revision, 3);
    assert.ok((await f.read()).stamp.endsWith(':3'));
    const repeat = terminal.status === 'completed'
      ? await w.complete(sent.claim, { verification: { passed: [1, 2], failed: 0 }, status: 'verified' })
      : await w.fail(sent.claim, 'TOOL_FAILED');
    assert.deepEqual(repeat, { kind: 'already_committed' });
    assert.equal((await w.complete(sent.claim, { ...result, verification: { passed: [2, 1] } })).kind, 'conflict');
    assert.deepEqual(await f.row(), terminal);
  });

  check('cancel requires proof, blocks dispatch and does not release the key', async f => {
    const w = f.writer();
    const { claim } = await w.begin();
    f.generation.cancelConfirmed = false;
    assert.equal((await w.cancel(claim)).kind, 'denied');
    assert.equal((await f.row()).revision, 1);
    f.generation.cancelConfirmed = true;
    const [a, b] = await Promise.all([w.cancel(claim), w.dispatch(claim)]);
    assert.deepEqual([a.kind, b.kind].sort(), ['committed', 'conflict']);
    if (a.kind === 'committed') {
      const row = await f.row();
      assert.equal(row.disposition, 'cancelled_before_effect');
      assert.equal(row.status, 'failed');
      assert.equal((await w.cancel(claim)).kind, 'already_committed');
    }
    assert.equal((await f.row()).revision, 2);
    assert.equal((await w.begin()).kind, 'exists');
  });

  check('no fallback for a lost generation or lost authorization', async f => {
    const w = f.writer();
    const { claim } = await w.begin();
    f.generation.ready = false;
    assert.equal((await w.dispatch(claim)).kind, 'unconfirmed');
    f.generation.ready = true;
    f.generation.epoch = randomUUID();
    assert.equal((await w.dispatch(claim)).kind, 'unconfirmed');
    assert.equal((await f.row()).revision, 1);
  });

  check('refuses failed and missing-step recovery without original identity', async f => {
    for (const steps of [[], [{ ...f.scope, status: 'failed' }]]) {
      const context = structuredClone(f.options.context);
      context.execution.steps = steps;
      delete context.execution.tenantId;
      assert.equal((await f.writer({ context }).begin()).kind, 'denied');
    }
    const bad = structuredClone(f.options.context);
    bad.attempt.resolvedInput.proposals[0].content = 'changed';
    assert.equal((await f.writer({ context: bad }).begin()).kind, 'denied');
    f.generation.fresh = false;
    assert.equal((await f.writer().begin()).kind, 'denied');
    assert.equal(await f.row(), null);
  });

  check('legacy claims remain replay barriers without upgrading', async f => {
    const old = await f.repo.begin({ ...f.scope, persistencePrincipal: f.options.principal });
    assert.equal(old.created, true);
    assert.equal((await f.writer().begin()).kind, 'exists');
    assert.equal(await f.read(), null);
    assert.deepEqual(await f.row(), old.record);
  });

  check('invalid payloads do not advance a claim or leak failure details', async f => {
    const w = f.writer();
    const sent = await w.dispatch((await w.begin()).claim);
    for (const value of [NaN, Infinity, undefined, 3n, -0, Number.MAX_SAFE_INTEGER + 1]) {
      assert.equal((await w.complete(sent.claim, { value })).kind, 'denied');
    }
    assert.equal((await w.fail(sent.claim, new Error('private payload'))).kind, 'denied');
    assert.equal((await f.row()).revision, 2);
    assert.equal((await w.fail(sent.claim, 'TOOL_FAILED')).kind, 'committed');
    assert.deepEqual((await f.row()).error, { code: 'TOOL_FAILED' });
  });

  check('bad bindings, unowned attempts and replacement rows never gain authority', async f => {
    const w = f.writer();
    const { claim } = await w.begin();
    const original = await f.row();
    const save = async row => {
      if (f.pool) await f.pool.query('UPDATE idempotency SET payload=$1', [row]);
      else if (f.source.db) f.source.db.run('UPDATE idempotency SET payload=?', [JSON.stringify(row)]);
      else f.repo.withLock(() => f.repo.write({ [original.key]: row }));
    };
    for (const field of ['key', ...Object.keys(f.scope)]) {
      const row = { ...original, [field]: 'different' };
      await save(row);
      assert.equal((await w.begin()).kind, 'denied', field);
      assert.equal((await w.dispatch(claim)).kind, 'denied', field);
    }
    await save({ ...original, metadata: { userId: 'different' } });
    assert.equal((await w.dispatch(claim)).kind, 'denied');
    for (const changed of [{ id: randomUUID() }, { revision: Number.MAX_SAFE_INTEGER },
      { owner: { ...original.owner, attemptId: 'changed' } }]) {
      const row = { ...original, ...changed };
      await save(row);
      assert.notEqual((await w.dispatch(claim)).kind, 'committed');
      assert.deepEqual(await f.row(), row);
    }
  });

  check('revoked permission and forged principal cannot dispatch', async f => {
    assert.equal((await f.writer({ principal: { ...f.options.principal } }).begin()).kind, 'denied');
    const w = f.writer();
    const start = await w.begin();
    f.generation.granted = false;
    assert.equal((await w.dispatch(start.claim)).kind, 'denied');
    assert.equal((await f.row()).revision, 1);
  });

  check('transfer fences the former owner and issues settlement authority only', async f => {
    const w = f.writer();
    const sent = await w.dispatch((await w.begin()).claim);
    const row = await f.row();
    const next = f.writer({ executorId: 'executor-2' });
    const target = { id: row.id, revision: 2 };
    assert.equal((await next.takeover(target)).kind, 'denied');
    f.generation.handoff = true;
    f.generation.settlement = { action: 'complete', result };
    if (f.pool) {
      assert.equal((await next.takeover(target)).kind, 'denied');
      await f.pool.query('UPDATE authority SET version=2');
    }
    const transferred = await next.takeover(target);
    assert.equal(transferred.kind, 'committed');
    assert.equal((await f.row()).owner.authority, 2);
    assert.equal((await next.dispatch(transferred.claim)).kind, 'conflict');
    assert.notEqual((await w.complete(sent.claim, result)).kind, 'committed');
    assert.equal((await next.fail(transferred.claim, 'TOOL_FAILED')).kind, 'denied');
    assert.equal((await next.complete(transferred.claim, result)).kind, 'committed');
    assert.equal((await f.row()).revision, 4);
  });
}

function permit(state, request) {
  return { ...state, granted: state.granted !== false, fresh: state.fresh !== false,
    cancelConfirmed: state.cancelConfirmed === true, dispatchAllowed: true,
    handoff: state.handoff === true, ...request };
}
module.exports = { setup, cases, permit };
