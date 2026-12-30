'use strict';

// Internal SQLite implementation. No route, tool, automatic startup or writer registration.
// readContext is a trusted, session-bound lookup of an immutable V2 attempt,
// its verified plan and canonical workspace. No request payload supplies proof.
const { createHash } = require('node:crypto');
const { isDeepStrictEqual: equal } = require('node:util');
const { assertPersistencePrincipal } = require('../../core/security/persistence-principal');
const { readReviewState } = require('../../core/execution/execution-review-contract');
const { confirmReview, confirmHistoricalReview } = require('../../core/execution/project-review-v2');
const reviewStore = require('../persistence/project-review-v2');
const evidence = require('./project-evidence-reader');
const { createReservationReader, belongsTo, readyEpoch } = require('./project-reservation-reader');
const { reservationStamp } = require('./project-reservation-stamp');
const { parseRecord } = require('./project-reservation-values');
const { identifier } = require('./project-reservation-owner');

const denied = Object.freeze({ kind: 'denied', retryable: false });
const unresolved = Object.freeze({ kind: 'unresolved', retryable: false });
const notProvisioned = Object.freeze({ kind: 'store_not_provisioned', retryable: false });
const unavailable = Object.freeze({ kind: 'unconfirmed', retryable: false });
const digest = fields => createHash('sha256').update(JSON.stringify(fields)).digest('hex');
const terminal = 'needs_review';

function owned(context, principal) {
  const scope = evidence.bindProjectScope(context);
  if (!scope || principal.role !== 'owner' || scope.userId !== principal.userId ||
      scope.tenantId !== principal.tenantId || context.session.sessionId !== principal.sessionId) return null;
  const { execution, attempt, plan } = context;
  if (!execution.goal || execution.goal.executionId !== scope.executionId ||
      execution.goal.userId !== scope.userId || execution.goal.tenantId !== scope.tenantId) return null;
  for (const source of [execution, execution.goal, attempt, plan]) {
    for (const key of ['tenantId', 'userId', 'executionId']) {
      if (source.metadata && Object.hasOwn(source.metadata, key) && source.metadata[key] !== scope[key]) return null;
    }
  }
  if ([execution.status, execution.goal?.status, execution.agentLifecycle, attempt.status]
    .some(value => value !== terminal)) return null;
  const { reason } = readReviewState(attempt.projectReview);
  if (!identifier(attempt.attemptId)) return null;
  return { scope, reason, id: attempt.projectReservationId, attemptId: attempt.attemptId };
}

function reservation(db, binding, epoch) {
  const { scope, id } = binding;
  const [raw] = db.query('SELECT status,payload FROM idempotency WHERE key=?', [scope.operationId]);
  if (!raw || Buffer.byteLength(raw.payload) > 1024 * 1024) return null;
  const row = parseRecord(raw.payload);
  if (row.owner?.attemptId !== binding.attemptId || row.owner.mode !== 'execution' ||
      row.owner.authority !== 1 || !identifier(row.owner.executorId) ||
      typeof row.startedAt !== 'string' || !Number.isFinite(Date.parse(row.startedAt)) ||
      new Date(row.startedAt).toISOString() !== row.startedAt) return null;
  if (!belongsTo(row, scope) || row.id !== id || raw.status !== row.status ||
      !Object.hasOwn(row, 'revision') || !Object.keys(scope).every(k => row[k] === scope[k])) return null;
  const stamp = reservationStamp(epoch, row.id, row.revision);
  return { row, stamp };
}

function supportsResolution(row, kind, checkedAt) {
  if (row.revision !== 2 || row.error !== null || row.result !== null) return false;
  if (kind === 'verified') {
    return row.status === 'running' && row.phase === 'dispatched' &&
      row.completedAt === null && !Object.hasOwn(row, 'disposition');
  }
  // Only the direct reserved -> cancelled transition can prove absence.
  if (typeof row.completedAt !== 'string') return false;
  const completed = Date.parse(row.completedAt);
  const checked = Date.parse(checkedAt);
  return kind === 'cancelled_before_effect' && row.status === 'failed' && row.phase === 'terminal' &&
    row.disposition === kind && checked <= Date.now() &&
    completed >= Date.parse(row.startedAt) && completed <= checked &&
    new Date(completed).toISOString() === row.completedAt;
}

function evidenceKind(report, count) {
  if (report?.kind !== 'evidence_report') return null;
  const { receipt, intent, relation } = report;
  if (relation === 'matched' && report.workspace === 'after' &&
      receipt?.state === 'present' && receipt.version === 1 && receipt.legacy === false &&
      receipt.record === 'verified' && receipt.count === count &&
      intent?.state === 'present' && intent.version === 3 && intent.legacy === false &&
      intent.record === 'pending' && intent.count === count) return 'verified';
  if (relation === 'not_comparable' && receipt?.state === 'absent' && intent?.state === 'absent') {
    return 'cancelled_before_effect';
  }
  return null;
}

function attemptKey(epoch, binding) {
  return digest([epoch, binding.scope, binding.id, binding.attemptId]);
}

function record(db, binding, epoch, expected, kind, checkedAt, isCurrent) {
  return db.transaction(() => {
    if (!isCurrent() || !equal(reservation(db, binding, epoch), expected)) return denied;
    // Offline provisioning only. This check neither migrates an existing
    // installation nor interprets a missing table as a lost commit.
    const tables = db.query("SELECT 1 FROM main.sqlite_master WHERE type='table' AND name='project_review_resolutions'");
    if (!tables.length) return notProvisioned;
    const attempt = attemptKey(epoch, binding);
    const proof = digest([expected.stamp, kind, binding.reason]);
    db.run(`INSERT INTO main.project_review_resolutions(attempt,proof,kind,checked_at)
      VALUES(?,?,?,?) ON CONFLICT(attempt) DO NOTHING`, [attempt, proof, kind, checkedAt]);
    const [saved] = db.query('SELECT proof,kind,checked_at FROM main.project_review_resolutions WHERE attempt=?', [attempt]);
    if (saved?.proof !== proof || saved.kind !== kind || !supportsResolution(expected.row, kind, saved.checked_at) ||
        new Date(saved.checked_at).toISOString() !== saved.checked_at) return unavailable;
    return Object.freeze({ kind, checkedAt: saved.checked_at, retryable: false });
  });
}

// Internal opt-in only. All storage and workspace dependencies come from the host.
function createSQLiteReviewResolution({ adapter, review, principal, workspaceRoot, isActive,
  directory, storeId, epoch, readGeneration }) {
  if (!review || typeof isActive !== 'function' || adapter.health().adapter !== 'sqlite') {
    throw new TypeError('Invalid SQLite review context');
  }
  const db = adapter.db;
  const options = { tenantId: principal.tenantId, persistencePrincipal: principal };
  function readContext(historical = false) {
    if (adapter.db !== db || isActive(principal.sessionId) !== true) throw new Error('Review unavailable');
    const confirm = historical === true ? confirmHistoricalReview : confirmReview;
    const saved = confirm(reviewStore.read(adapter, review.executionId, options));
    if (!equal(saved, review)) throw new Error('Review changed');
    const attempt = saved.steps.at(-1);
    const { executionId } = saved;
    const { planRevision, step, tool, resolvedInput } = attempt;
    return {
      session: { ...principal, authorized: true },
      execution: { ...saved, planRevision },
      attempt: { ...attempt, executionId },
      plan: { executionId, planRevision, step, tool, input: resolvedInput, workspaceRoot }
    };
  }
  return createProjectResolution({ db, principal, review, isActive, directory, storeId,
    epoch, readGeneration, readContext }, readContext);
}

function createProjectResolution({ db, storeId, epoch, readGeneration, principal, readContext, directory, review, isActive }, confirmAtCommit) {
  if (review !== undefined && typeof isActive !== 'function') {
    throw Object.assign(new TypeError('A bound review requires an active session check'), {
      code: 'PROJECT_REVIEW_SESSION_CHECK_REQUIRED'
    });
  }
  // A synchronous control read is mandatory inside BEGIN IMMEDIATE. A replaced
  // handle must never be treated as a new store for an old attempt.
  const isCurrent = () => readyEpoch(readGeneration(), storeId) === epoch &&
    (isActive ? isActive(principal.sessionId) === true : review === undefined);

  function bind(context) {
    const binding = owned(context, principal);
    if (!binding || review === undefined) return binding;
    const step = review.steps?.at(-1);
    if (!step || review.executionId !== binding.scope.executionId ||
        review.tenantId !== principal.tenantId || review.userId !== principal.userId ||
        step.attemptId !== binding.attemptId || step.projectReservationId !== binding.id ||
        step.operationId !== binding.scope.operationId || step.projectReview?.reason !== binding.reason) return null;
    return binding;
  }
  async function check() {
    try { assertPersistencePrincipal(principal); } catch { return denied; }
    try {
      if (!isCurrent() || db.connection.isTransaction !== false) return unavailable;
      const context = await readContext();
      const proposals = context?.plan?.input?.proposals;
      if (!Array.isArray(proposals) || !proposals.length || proposals.length > 10) return unresolved;
      const binding = bind(context);
      if (!binding) return denied;
      if (binding.reason !== 'outcome_unknown') return unresolved;
      const count = proposals.length;
      const initial = reservation(db, binding, epoch);
      if (!initial) return denied;
      const readDurableReservation = createReservationReader({
        scope: binding.scope, principal, storeId,
        readGeneration,
        currentSource: () => ({ kind: 'sqlite', db, storeId, epoch })
      });
      const readOwned = async () => {
        const current = await readContext();
        return equal(binding, bind(current)) ? current : null;
      };
      const report = await evidence.inspectForResolution({ directory, readContext: readOwned, readDurableReservation });
      if (!equal(binding, bind(await readContext())) || db.connection.isTransaction !== false ||
          !equal(initial, reservation(db, binding, epoch))) return denied;
      if (report?.kind === 'identity_denied') return denied;
      const kind = evidenceKind(report, count);
      const checkedAt = new Date().toISOString();
      if (!kind || !supportsResolution(initial.row, kind, checkedAt)) return unresolved;
      return record(db, binding, epoch, initial, kind, checkedAt, () => {
        if (confirmAtCommit) confirmAtCommit();
        return isCurrent();
      });
    } catch {
      return unavailable;
    }
  }

  // Historical observation only. Never inspect workspace files or create a table on GET.
  check.read = async function read() {
    try {
      assertPersistencePrincipal(principal);
      if (!isCurrent() || db.connection.isTransaction !== false) return unavailable;
      const binding = bind(await readContext(true));
      if (!binding || !isCurrent() || db.connection.isTransaction !== false) return denied;
      if (binding.reason !== 'outcome_unknown') return null;
      if (!db.query("SELECT 1 FROM main.sqlite_master WHERE type='table' AND name='project_review_resolutions'").length) return null;
      const [saved] = db.query('SELECT proof,kind,checked_at FROM main.project_review_resolutions WHERE attempt=?',
        [attemptKey(epoch, binding)]);
      if (!saved) return null;
      const current = reservation(db, binding, epoch);
      if (!current || !supportsResolution(current.row, saved.kind, saved.checked_at) ||
          saved.proof !== digest([current.stamp, saved.kind, binding.reason]) ||
          new Date(saved.checked_at).toISOString() !== saved.checked_at || !isCurrent()) return unavailable;
      return Object.freeze({ kind: saved.kind, checkedAt: saved.checked_at, retryable: false });
    } catch { return unavailable; }
  };
  return check;
}

module.exports = { createProjectResolution, createSQLiteReviewResolution };
