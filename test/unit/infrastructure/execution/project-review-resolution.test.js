'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const createPersistence = require('../../../../src/infrastructure/persistence/persistence-factory');
const { createPersistencePrincipal } = require('../../../../src/core/security/persistence-principal');
const evidence = require('../../../../src/infrastructure/execution/project-evidence-reader');
const { bindProjectScope } = evidence;
const { createReviewState } = require('../../../../src/core/execution/execution-review-contract');
const { reservationStamp } = require('../../../../src/infrastructure/execution/project-reservation-stamp');
const subject = '../../../../src/infrastructure/execution/project-review-resolution';
const absent = { state: 'absent' };
const verified = { kind: 'evidence_report', relation: 'matched', workspace: 'after',
  receipt: { state: 'present', version: 1, legacy: false, record: 'verified', count: 1 },
  intent: { state: 'present', version: 3, legacy: false, record: 'pending', count: 1 } };
const unresolved = { kind: 'unresolved', retryable: false };

async function fixture(t, reason = 'outcome_unknown', provision = true) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-resolution-'));
  const open = () => createPersistence({ persistenceMode: 'sqlite', databaseFile: path.join(root, 'review.db') });
  let service = open();
  t.after(async () => { await service.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const principal = createPersistencePrincipal({ tenantId: 'local', userId: 'owner', role: 'owner', sessionId: 'session' });
  const input = { proposals: [{ action: 'create', path: 'private.txt', content: 'SECRET' }] };
  const execution = { userId: 'owner', tenantId: 'local', executionId: 'execution', planRevision: 1 };
  const plan = { executionId: 'execution', planRevision: 1, step: 1, tool: 'project.execute_change', workspaceRoot: root, input };
  const operationId = createHash('sha256').update(JSON.stringify({ tenantId: 'local', executionId: 'execution',
    planRevision: 1, step: 1, tool: plan.tool, input })).digest('hex');
  const id = randomUUID(), epoch = randomUUID();
  const attempt = { ...execution, step: 1, tool: plan.tool, operationId, resolvedInput: input,
    attemptId: randomUUID(), status: 'running', projectReservationId: id, projectReview: createReviewState({ currentStatus: 'running', reason }) };
  const context = { session: { authorized: true, userId: 'owner', tenantId: 'local', sessionId: 'session' },
    execution: { ...execution, status: 'needs_review', agentLifecycle: 'needs_review', goal: { ...execution, status: 'needs_review' } },
    plan, attempt: { ...attempt, status: 'needs_review' } };
  const row = { ...bindProjectScope(context), key: operationId, id, revision: 2, phase: 'dispatched', status: 'running',
    startedAt: new Date().toISOString(), owner: { attemptId: attempt.attemptId, executorId: 'fixture', authority: 1, mode: 'execution' },
    result: null, error: null, completedAt: null };
  const db = () => service.adapter.db;
  if (provision) {
    const sql = fs.readFileSync(path.resolve(__dirname,
      '../../../../src/infrastructure/persistence/sqlite/migrations/project-review-resolutions-v1.sql'), 'utf8');
    db().transaction(() => db().exec(sql));
  }
  function put() {
    db().run('INSERT OR REPLACE INTO idempotency(key,payload,status,updated_at) VALUES(?,?,?,?)',
      [operationId, JSON.stringify(row), row.status, 'fixture']);
  }
  put();
  const generation = { storeId: 'local-test', ready: true, epoch };
  const ports = { principal, epoch, storeId: generation.storeId,
    readGeneration: () => ({ ...generation }), directory: root, readContext: async () => context,
    readEvidence: async ({ readDurableReservation }) => {
      const found = await readDurableReservation(Object.freeze({ tenantId: 'local', operationId }));
      assert.equal(found.stamp, reservationStamp(epoch, id, 2));
      return verified;
    } };
  function check(overrides = {}) {
    const { createProjectResolution } = require(subject);
    const { readEvidence, ...binding } = { ...ports, ...overrides };
    if (!readEvidence) return createProjectResolution({ db: db(), ...binding })();
    const mock = t.mock.method(evidence, 'inspectForResolution', readEvidence);
    return createProjectResolution({ db: db(), ...binding })().finally(() => mock.mock.restore());
  }
  const lookup = overrides => require(subject).createProjectResolution({ ...ports, db: db(), ...overrides }).read();
  return { check, lookup, db, row, put, context, principal, generation, root, reopen: async () => { await service.close(); service = open(); } };
}

test('verified historical effect survives reopen without rewriting the held attempt or reservation', async t => {
  const f = await fixture(t);
  const before = structuredClone(f.context);
  const reservation = f.db().query('SELECT * FROM idempotency');
  const result = await f.check();
  assert.equal(result.kind, 'verified');
  assert.equal(result.retryable, false);
  assert.equal(new Date(result.checkedAt).toISOString(), result.checkedAt);
  assert.deepEqual(Object.keys(result).sort(), ['checkedAt', 'kind', 'retryable']);
  await f.reopen();
  assert.deepEqual(await f.check(), result);
  assert.deepEqual(f.context, before);
  assert.deepEqual(f.db().query('SELECT * FROM idempotency'), reservation);
  const records = f.db().query('SELECT * FROM project_review_resolutions');
  assert.equal(records.length, 1);
  assert.doesNotMatch(JSON.stringify(records), /SECRET|private.txt|session/);
});

test('absence, rollback, legacy or contradictory evidence cannot prove non-execution', async t => {
  const f = await fixture(t);
  for (const report of [
    { kind: 'evidence_report', receipt: absent, intent: absent, relation: 'not_comparable' },
    { ...verified, receipt: { ...verified.receipt, record: 'rolled_back' } },
    { ...verified, receipt: { ...verified.receipt, legacy: true } },
    { ...verified, workspace: 'mixed' }, { ...verified, workspace: 'before' },
    { ...verified, intent: absent }, { ...verified, relation: 'mismatched' },
    { kind: 'not_executed' }, { kind: 'reader_unavailable' }
  ]) assert.deepEqual(await f.check({ readEvidence: async () => report }), unresolved);
});

test('a reconciliation conflict stays held even with a matching receipt', async t => {
  const f = await fixture(t, 'reconciliation_conflict');
  assert.deepEqual(await f.check(), unresolved);
});

test('wrong owner, expired session, forged principal and unversioned reservation stop before evidence', async t => {
  const f = await fixture(t);
  let reads = 0;
  const readEvidence = async () => { reads++; return verified; };
  for (const principal of [{ ...f.principal }, createPersistencePrincipal({ ...f.principal, userId: 'other' }),
    createPersistencePrincipal({ ...f.principal, role: 'user' })]) {
    assert.equal((await f.check({ principal, readEvidence })).kind, 'denied');
  }
  f.context.session.authorized = false;
  assert.equal((await f.check({ readEvidence })).kind, 'denied');
  f.context.session.authorized = true;
  delete f.row.revision;
  f.put();
  assert.equal((await f.check({ readEvidence })).kind, 'denied');
  assert.equal(reads, 0);
});

test('a new reservation revision or session loss during inspection prevents publication', async t => {
  const f = await fixture(t);
  assert.equal((await f.check({ readEvidence: async () => {
    f.row.revision++; f.put(); return verified;
  } })).kind, 'denied');
  assert.equal((await f.check({ readEvidence: async () => {
    f.context.session.authorized = false; return verified;
  } })).kind, 'denied');
});

test('two consistent documents about different changes cannot verify the approved plan', () => {
  const { report } = require('../../../../src/infrastructure/execution/project-evidence-documents');
  const approved = [{ action: 'create', path: 'target', content: 'approved' }];
  const receipt = { slot: verified.receipt, changes: [{ ...approved[0], content: 'other' }] };
  const intent = { slot: verified.intent, changes: [{ action: 'create', path: 'target',
    afterContentSha256: createHash('sha256').update('other').digest('hex') }] };
  assert.equal(report(receipt, intent, approved).relation, 'mismatched');
});

test('only a durable pre-dispatch cancellation can establish absence, never a missing receipt alone', async t => {
  const f = await fixture(t);
  const missing = { kind: 'evidence_report', receipt: absent, intent: absent, relation: 'not_comparable' };
  const readEvidence = async () => missing;
  assert.deepEqual(await f.check({ readEvidence }), unresolved);
  Object.assign(f.row, { phase: 'terminal', status: 'failed', disposition: 'cancelled_before_effect',
    completedAt: new Date().toISOString() });
  f.put();
  assert.deepEqual(await f.check({ readEvidence: async () => verified }), unresolved);
  const result = await f.check({ readEvidence });
  assert.equal(result.kind, 'cancelled_before_effect');
  assert.equal(result.retryable, false);
  assert.equal(f.db().query('SELECT status FROM idempotency')[0].status, 'failed');
});

test('a V1 running hold is never promoted to an authoritative terminal review', async t => {
  const f = await fixture(t);
  f.context.execution.status = 'running';
  assert.equal((await f.check()).kind, 'denied');
});

test('generation replacement while evidence is read cannot commit into the old store', async t => {
  const f = await fixture(t);
  assert.notEqual((await f.check({ readEvidence: async () => {
    f.generation.epoch = randomUUID();
    return verified;
  } })).kind, 'verified');
  assert.deepEqual(f.db().query('SELECT * FROM project_review_resolutions'), []);
});

test('transaction failure produces no resolution or retry grant', async t => {
  const f = await fixture(t);
  t.mock.method(f.db(), 'transaction', () => { throw Error('storage unavailable'); });
  assert.deepEqual(await f.check(), { kind: 'unconfirmed', retryable: false });
});

test('real receipt, intent, workspace and reservation are all required', { skip: process.platform !== 'linux' }, async t => {
  const f = await fixture(t);
  const Store = require('../../../../src/infrastructure/execution/project-operation-receipt-store');
  const directory = path.join(f.root, 'evidence');
  const store = new Store({ directory });
  const { tenantId, operationId, workspaceId, changeSetHash } = f.row;
  const binding = { tenantId, operationId, workspaceId, changeSetHash };
  const [change] = f.context.plan.input.proposals;
  store.beginIntent({ ...binding, changes: [{ action: change.action, path: change.path,
    beforeExists: false, beforeMode: null, beforeType: 'absent', beforeContent: null,
    beforeContentSha256: null, afterContentSha256: createHash('sha256').update(change.content).digest('hex') }] });
  const inspect = () => f.check({ directory, readEvidence: null });
  assert.deepEqual(await inspect(), unresolved);
  store.write({ ...binding, requireIntentJournal: true, result: { status: 'verified',
    verification: { status: 'passed', failed: 0 }, changeSet: { changes: [change] } } });
  assert.deepEqual(await inspect(), unresolved);
  const file = path.join(f.root, change.path);
  fs.writeFileSync(file, change.content, { mode: 0o600 });
  assert.equal((await inspect()).kind, 'verified');
  fs.writeFileSync(file, 'other');
  assert.deepEqual(await inspect(), unresolved);
});

test('a reservation for another attempt cannot resolve this review', async t => {
  const f = await fixture(t);
  f.row.owner.attemptId = randomUUID();
  f.put();
  assert.equal((await f.check()).kind, 'denied');
});

test('a foreign goal, a conflicting owner or ambiguous tenant cannot settle an attempt', async t => {
  const f = await fixture(t);
  for (const changes of [
    { goal: { ...f.context.execution.goal, userId: 'other' } },
    { goal: { ...f.context.execution.goal, executionId: 'other' } },
    { metadata: { userId: 'other' } }, { metadata: { tenantId: 'other' } }
  ]) {
    const context = { ...f.context, execution: { ...f.context.execution, ...changes } };
    assert.equal((await f.check({ readContext: async () => context })).kind, 'denied');
  }
});

test('an unprovisioned store stays unchanged during an evidence request', async t => {
  const f = await fixture(t, 'outcome_unknown', false);
  assert.deepEqual(await f.check(), { kind: 'store_not_provisioned', retryable: false });
  assert.deepEqual(f.db().query("SELECT name FROM sqlite_master WHERE name='project_review_resolutions'"), []);
});

test('a malformed plan is refused before opening evidence', async t => {
  const f = await fixture(t);
  delete f.context.plan.input.proposals;
  assert.deepEqual(await f.check(), unresolved);
});

test('a documented cancellation is checked against real absence of both records on Linux',
  { skip: process.platform !== 'linux' }, async t => {
    const f = await fixture(t);
    const directory = path.join(f.root, 'private');
    fs.mkdirSync(directory, { mode: 0o700 });
    const inspect = () => f.check({ directory, readEvidence: null });
    assert.deepEqual(await inspect(), unresolved);
    Object.assign(f.row, { phase: 'terminal', status: 'failed', disposition: 'cancelled_before_effect',
      completedAt: new Date().toISOString() });
    f.put();
    const saved = await inspect();
    assert.equal(saved.kind, 'cancelled_before_effect');
    await f.reopen();
    assert.deepEqual(await f.lookup(), saved);
    assert.deepEqual(fs.readdirSync(directory), []);
  });

test('stored verification is scoped to the authenticated attempt and live session', async t => {
  const f = await fixture(t);
  const saved = await f.check();
  assert.equal(saved.kind, 'verified');
  const review = { ...f.context.execution, steps: [f.context.attempt] };
  const bound = { review, isActive: () => true };
  assert.deepEqual(await f.lookup(bound), saved);
  assert.equal((await f.lookup({ ...bound, isActive: () => false })).kind, 'unconfirmed');
  for (const patch of [{ attemptId: randomUUID() }, { projectReservationId: randomUUID() }, { operationId: '0'.repeat(64) }]) {
    const different = { ...review, steps: [{ ...f.context.attempt, ...patch }] };
    assert.equal((await f.lookup({ ...bound, review: different })).kind, 'denied');
  }
  assert.equal((await f.lookup({ ...bound, review: { ...review, executionId: 'other' } })).kind, 'denied');
});

test('expired authority during evidence inspection prevents recording a decision', async t => {
  const f = await fixture(t);
  let active = true;
  const result = await f.check({
    isActive: () => active,
    readEvidence: async () => { active = false; return verified; }
  });
  assert.notEqual(result.kind, 'verified');
  assert.deepEqual(f.db().query('SELECT * FROM project_review_resolutions'), []);
});

test('review-bound resolution requires a session checker at construction', () => {
  const { createProjectResolution } = require(subject);
  for (const isActive of [undefined, null, false, true, 'active', {}]) {
    assert.throws(() => createProjectResolution({ review: {}, isActive }),
      { name: 'TypeError', code: 'PROJECT_REVIEW_SESSION_CHECK_REQUIRED' });
  }
  assert.doesNotThrow(() => createProjectResolution({ review: {}, isActive: () => false }));
  assert.doesNotThrow(() => createProjectResolution({}));
});

async function cancelledFixture(t) {
  const f = await fixture(t);
  Object.assign(f.row, { phase: 'terminal', status: 'failed', disposition: 'cancelled_before_effect',
    completedAt: new Date().toISOString() });
  f.put();
  const readEvidence = async () => ({
    kind: 'evidence_report', receipt: absent, intent: absent, relation: 'not_comparable'
  });
  return { f, readEvidence };
}

test('historical cancellation survives reopen without inspection, replay or changes', async t => {
  const { f, readEvidence } = await cancelledFixture(t);
  assert.equal(await f.lookup(), null);
  const saved = await f.check({ readEvidence });
  assert.equal(saved.kind, 'cancelled_before_effect');
  assert.equal(saved.retryable, false);
  const context = structuredClone(f.context);
  const rows = () => [f.db().query('SELECT * FROM idempotency'),
    f.db().query('SELECT * FROM project_review_resolutions')];
  const before = rows();
  await f.reopen();
  const spy = t.mock.method(evidence, 'inspectForResolution', () => assert.fail('unexpected inspection'));
  const bound = { review: { ...f.context.execution, steps: [f.context.attempt] }, isActive: () => true };
  assert.deepEqual(await f.lookup(), saved);
  assert.deepEqual(await f.lookup(bound), saved);
  assert.equal((await f.lookup({ ...bound, isActive: () => false })).kind, 'unconfirmed');
  assert.equal(spy.mock.callCount(), 0);
  assert.deepEqual(rows(), before);
  assert.deepEqual(f.context, context);
});

test('historical cancellation requires the original direct cancellation and proof', async t => {
  const { f, readEvidence } = await cancelledFixture(t);
  const saved = await f.check({ readEvidence });
  const original = structuredClone(f.row);
  for (const patch of [
    { status: 'running' }, { phase: 'dispatched' }, { revision: 3 }, { disposition: 'rolled_back' },
    { error: {} }, { result: {} }, { completedAt: null }, { completedAt: '1970-01-01T00:00:00.000Z' },
    { completedAt: '2999-01-01T00:00:00.000Z' }, { owner: { ...original.owner, attemptId: randomUUID() } }
  ]) {
    Object.assign(f.row, original, patch);
    f.put();
    assert.equal((await f.lookup()).kind, 'unconfirmed');
  }
  Object.assign(f.row, original);
  delete f.row.disposition;
  f.put();
  assert.equal((await f.lookup()).kind, 'unconfirmed');
  Object.assign(f.row, original);
  f.put();
  assert.deepEqual(await f.lookup(), saved);
  f.db().run('UPDATE project_review_resolutions SET proof=?', ['0'.repeat(64)]);
  assert.equal((await f.lookup()).kind, 'unconfirmed');
});

test('a future completion cannot establish a cancellation at check time', async t => {
  const { f, readEvidence } = await cancelledFixture(t);
  f.row.completedAt = '2999-01-01T00:00:00.000Z';
  f.put();
  assert.deepEqual(await f.check({ readEvidence }), unresolved);
  assert.equal(f.db().query('SELECT * FROM project_review_resolutions').length, 0);
});

test('historical cancellation cannot predate completion or come from the future', async t => {
  const { f, readEvidence } = await cancelledFixture(t);
  const saved = await f.check({ readEvidence });
  assert.equal(saved.kind, 'cancelled_before_effect');
  for (const time of ['1970-01-01T00:00:00.000Z', '2999-01-01T00:00:00.000Z']) {
    f.db().run('UPDATE project_review_resolutions SET checked_at=?', [time]);
    assert.equal((await f.lookup()).kind, 'unconfirmed');
    assert.equal((await f.check({ readEvidence })).kind, 'unconfirmed');
    assert.equal(f.db().query('SELECT checked_at FROM project_review_resolutions')[0].checked_at, time);
  }
});

test('missing evidence alone never opens a recording transaction', async t => {
  const f = await fixture(t);
  const transaction = t.mock.method(f.db(), 'transaction');
  assert.deepEqual(await f.check({ readEvidence: async () => ({
    kind: 'evidence_report', receipt: absent, intent: absent, relation: 'not_comparable'
  }) }), unresolved);
  assert.equal(transaction.mock.callCount(), 0);
});

test('a valid proof for one resolution cannot be read against the other reservation shape', async t => {
  const { f, readEvidence } = await cancelledFixture(t);
  assert.equal((await f.check({ readEvidence })).kind, 'cancelled_before_effect');
  Object.assign(f.row, { status: 'running', phase: 'dispatched', completedAt: null });
  delete f.row.disposition;
  f.put();
  assert.equal((await f.lookup()).kind, 'unconfirmed');

  const other = await fixture(t);
  assert.equal((await other.check()).kind, 'verified');
  Object.assign(other.row, { status: 'failed', phase: 'terminal',
    disposition: 'cancelled_before_effect', completedAt: other.row.startedAt });
  other.put();
  assert.equal((await other.lookup()).kind, 'unconfirmed');
});
