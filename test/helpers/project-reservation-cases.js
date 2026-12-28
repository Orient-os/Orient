'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID, createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createPersistencePrincipal } = require('../../src/core/security/persistence-principal');
const readEvidence = require('../../src/infrastructure/execution/project-evidence-reader');
const digest = value => createHash('sha256').update(value).digest('hex');

async function fixture(t, open) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-reservation-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const evidence = path.join(directory, 'evidence');
  fs.mkdirSync(evidence, { mode: 0o700 });
  const tenantId = 'tenant';
  const userId = 'owner';
  const executionId = 'execution';
  const tool = 'project.execute_change';
  const step = 1;
  const planRevision = 2;
  const input = { proposals: [{ action: 'create', path: 'one', content: 'test' }] };
  const operationId = digest(JSON.stringify({ tenantId, executionId, planRevision, step, tool, input }));
  const key = Object.freeze({ tenantId, operationId });
  const attempt = { executionId, planRevision, step, tool, operationId };
  const workspaceRoot = '/work';
  const context = {
    session: { authorized: true, userId, tenantId },
    execution: { executionId, planRevision, userId, tenantId },
    plan: { executionId, planRevision, tool, step, workspaceRoot, input },
    attempt: { ...attempt, resolvedInput: input }
  };
  const scope = Object.freeze({ ...attempt, tenantId, userId, workspaceId: digest(workspaceRoot),
    changeSetHash: digest(JSON.stringify(input.proposals)) });
  const principal = createPersistencePrincipal({ tenantId, userId, role: 'owner', sessionId: 'session' });
  const binding = { ...attempt, tenantId, key: operationId };
  const row = { ...binding, id: randomUUID(), revision: 1, status: 'running', result: null, error: null };
  const generation = { storeId: 'runtime', ready: true, epoch: randomUUID() };
  const store = await open(t, directory, key);
  await store.put(row);
  const options = { scope, principal, storeId: generation.storeId, readGeneration: () => ({ ...generation }),
    currentSource: () => ({ ...store.source, storeId: generation.storeId, epoch: generation.epoch }) };
  const { createReservationReader } = require('../../src/infrastructure/execution/project-reservation-reader');
  const bind = overrides => createReservationReader({ ...options, ...overrides });
  const read = bind();
  async function report(between, port = read) {
    let calls = 0;
    const result = await readEvidence({ directory: evidence, readDurableReservation: port,
      readContext: async () => {
        if (++calls === 2) await between();
        return context;
      } });
    return { result, calls };
  }
  return { options, key, binding, generation, row, store, bind, read, report };
}

function reservationCases(name, open) {
  const check = (label, run) => test(name + ' reservation: ' + label, async t => run(await fixture(t, open)));

  check('returns a frozen minimal projection and observes committed changes', async f => {
    const first = await f.read(f.key);
    assert.deepEqual(first, { ...f.binding, stamp: 'r1:' + f.generation.epoch + ':' + f.row.id + ':1' });
    assert.ok(Object.isFrozen(first));
    const second = await f.bind()(f.key);
    assert.notEqual(second, first);
    assert.deepEqual(second, first);
    await f.store.put({ ...f.row, result: { private: true }, revision: 2 });
    assert.equal((await f.read(f.key)).stamp, first.stamp.slice(0, -1) + '2');
    await f.store.put({ ...f.row, status: 'failed', revision: 3, error: { message: 'private' } });
    assert.equal((await f.read(f.key)).stamp, first.stamp.slice(0, -1) + '3');
    await f.store.put({ ...f.row, revision: Number.MAX_SAFE_INTEGER });
    assert.ok((await f.read(f.key)).stamp.endsWith(':9007199254740991'));
  });

  check('denies missing, foreign and legacy records before projecting private fields', async f => {
    for (const fields of [
      { tenantId: null }, { tenantId: 'other' }, { operationId: 'other' }, { key: 'other' },
      { executionId: 'other' }, { step: '1' }, { planRevision: 1 }, { tool: 'other' },
      { userId: 'other', revision: 0 }, { userId: 'owner', metadata: { userId: 'other' } },
      { metadata: { tenantId: 'other' } }, { metadata: { executionId: 'other' } },
      { workspaceId: 'other' }, { changeSetHash: 'other' }, { id: undefined }, { revision: undefined }
    ]) {
      await f.store.put({ ...f.row, ...fields });
      assert.equal(await f.read(f.key), null, JSON.stringify(fields));
    }
    await f.store.remove();
    assert.equal(await f.read(f.key), null);
  });

  check('rejects wrong request or principal before storage access', async f => {
    let count = 0;
    const stop = () => { count++; throw Error('unexpected'); };
    const read = f.bind({ readGeneration: stop });
    for (const key of [{}, { ...f.key, tenantId: 'other' }, { ...f.key, operationId: '0'.repeat(64) }]) {
      assert.equal(await read(Object.freeze(key)), null);
    }
    const principal = createPersistencePrincipal({ ...f.options.principal, userId: 'other' });
    assert.equal(await f.bind({ principal, readGeneration: stop })(f.key), null);
    assert.equal(count, 0);
    await assert.rejects(f.bind({ principal: { ...f.options.principal } })(f.key), /Reservation unavailable/);
  });

  check('distinguishes corrupt versions and untrusted sources from absence', async f => {
    for (const fields of [{ id: null }, { id: 'x' }, ...[null, 0, -1, 1.5, '1', 2 ** 53].map(revision => ({ revision }))]) {
      await f.store.put({ ...f.row, ...fields });
      await assert.rejects(f.read(f.key), /Reservation unavailable/);
    }
    await f.store.put(f.row);
    for (const currentSource of [() => null, () => ({ ...f.options.currentSource(), epoch: randomUUID() }),
      () => ({ ...f.options.currentSource(), storeId: 'old' }), () => { throw Error('sensitive'); }]) {
      await assert.rejects(f.bind({ currentSource })(f.key), { message: 'Reservation unavailable' });
    }
    let n = 0;
    const readGeneration = () => ({ ...f.generation, ready: ++n === 1 });
    await assert.rejects(f.bind({ readGeneration })(f.key), /Reservation unavailable/);
    assert.equal(n, 2);
    await assert.rejects(f.bind({ readGeneration: () => ({ ...f.generation, epoch: randomUUID() }),
      currentSource: () => f.options.currentSource() })(f.key), /Reservation unavailable/);
  });

  if (process.platform === 'linux') {
    check('rechecks an actual committed mutation before returning even an absent-file report', async f => {
      const stable = await f.report(async () => {});
      assert.equal(stable.result.kind, 'evidence_report');
      assert.equal(stable.calls, 2);
      for (const change of [
        () => f.store.put({ ...f.row, status: 'completed', result: 'done', revision: 2 }),
        () => f.store.put({ ...f.row, result: 'new', revision: 2 }),
        () => f.store.remove(),
        async () => { await f.store.remove(); await f.store.put({ ...f.row, id: randomUUID() }); },
        () => { f.generation.epoch = randomUUID(); }
      ]) {
        await f.store.put(f.row);
        assert.deepEqual(await f.report(change), { calls: 2, result: { kind: 'identity_denied' } });
      }
      assert.deepEqual(await f.report(() => { f.generation.ready = false; }),
        { calls: 2, result: { kind: 'identity_unavailable' } });
      assert.deepEqual(await f.report(() => assert.fail('second gate')),
        { calls: 1, result: { kind: 'identity_unavailable' } });
    });
  }
}

module.exports = { reservationCases, fixture };
