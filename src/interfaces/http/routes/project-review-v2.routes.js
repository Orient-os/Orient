'use strict';

const { assertPersistencePrincipal } = require('../../../core/security/persistence-principal');
const { confirmReview, confirmHistoricalReview } = require('../../../core/execution/project-review-v2');

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff', 'X-ORIENT-API-Version': 'v2' });
  res.end(JSON.stringify(body));
}

// Internal factory only. read must be a fresh, scoped, consistent aggregate
// lookup. Neither the submitted body nor the write result establishes durability.
module.exports = function createReviewRoutes({ read, resolve, readResolution }) {
  async function project(res, id, principal, action) {
    const reject = (status, code) => send(res, status, { ok: false, code, retryable: false,
      ...(status === 503 ? { message: code === 'PROJECT_REVIEW_STORE_NOT_PROVISIONED'
        ? 'مخزن الحسم غير مجهّز.' : 'تعذّر تأكيد حفظ الحالة. لا تكرّر الطلب.' } : {}) });
    try {
      if (assertPersistencePrincipal(principal).role !== 'owner') return reject(403, 'OWNER_REQUIRED');
    } catch {
      return reject(403, 'OWNER_REQUIRED');
    }
    let saved;
    let historicalCancellation = false;
    try {
      const pair = await read(id, { tenantId: principal.tenantId, persistencePrincipal: principal });
      const execution = pair?.execution;
      if (execution && (execution.userId !== principal.userId || execution.tenantId !== principal.tenantId ||
          execution.executionId !== id)) return reject(404, 'EXECUTION_NOT_FOUND');
      historicalCancellation = action !== 'resume' && pair?.reservation?.status === 'failed' &&
        typeof readResolution === 'function';
      saved = historicalCancellation ? confirmHistoricalReview(pair) : confirmReview(pair);
    } catch {
      return reject(503, 'PROJECT_EXECUTION_STATUS_UNCONFIRMED');
    }
    const { reason } = saved.steps.at(-1).projectReview;
    const task = { id, status: saved.status, review: { reason, retryable: false } };
    const scope = { persistencePrincipal: principal, tenantId: principal.tenantId };
    async function recorded() {
      const expected = historicalCancellation ? 'cancelled_before_effect' : 'verified';
      const result = await readResolution(id, scope, saved);
      if (result === null) return null;
      if (result?.kind !== expected || result.retryable !== false ||
          typeof result.checkedAt !== 'string' || new Date(result.checkedAt).toISOString() !== result.checkedAt) {
        throw new Error('Invalid resolution');
      }
      return { kind: expected, checkedAt: result.checkedAt, retryable: false };
    }
    // A historical cancellation is never a request to resolve again. Its
    // saved result must be present and valid for either view.
    if (historicalCancellation) {
      if (reason !== 'outcome_unknown') return reject(503, 'PROJECT_EXECUTION_STATUS_UNCONFIRMED');
      try {
        const result = await recorded();
        if (!result) return reject(503, 'PROJECT_EXECUTION_STATUS_UNCONFIRMED');
        if (action === 'task') return send(res, 200, { ok: true, task: { ...task, resolution: result } });
        return send(res, 200, { ok: true, task, resolution: result });
      } catch { return reject(503, 'PROJECT_EXECUTION_STATUS_UNCONFIRMED'); }
    }
    if (action === 'task') {
      if (reason === 'outcome_unknown' && typeof readResolution === 'function') {
        try {
          const result = await recorded();
          if (result) task.resolution = result;
        } catch { return reject(503, 'PROJECT_EXECUTION_STATUS_UNCONFIRMED'); }
      }
      return send(res, 200, { ok: true, task });
    }
    if (action === 'resolve') {
      if (typeof resolve !== 'function') return reject(503, 'PROJECT_REVIEW_STORE_NOT_PROVISIONED');
      try {
        const outcome = await resolve(id, scope, saved);
        if (outcome?.kind === 'denied') return reject(404, 'EXECUTION_NOT_FOUND');
        if (outcome?.kind === 'store_not_provisioned') return reject(503, 'PROJECT_REVIEW_STORE_NOT_PROVISIONED');
        if (outcome?.kind === 'unresolved' && outcome.retryable === false) {
          return send(res, 200, { ok: true, task, resolution: { kind: 'unresolved', retryable: false } });
        }
        if (reason === 'outcome_unknown' && outcome?.retryable === false &&
            outcome.kind === 'verified' &&
            typeof outcome.checkedAt === 'string' && new Date(outcome.checkedAt).toISOString() === outcome.checkedAt) {
          if (typeof readResolution === 'function') {
            const stored = await recorded();
            if (!stored || stored.kind !== outcome.kind || stored.checkedAt !== outcome.checkedAt) {
              return reject(503, 'PROJECT_EXECUTION_STATUS_UNCONFIRMED');
            }
          }
          return send(res, 200, { ok: true, task,
            resolution: { kind: outcome.kind, checkedAt: outcome.checkedAt, retryable: false } });
        }
      } catch { /* Never forward evidence-reader diagnostics. */ }
      return reject(503, 'PROJECT_EXECUTION_STATUS_UNCONFIRMED');
    }
    const code = reason === 'outcome_unknown'
      ? 'PROJECT_EXECUTION_OUTCOME_UNKNOWN' : 'PROJECT_EXECUTION_RECONCILIATION_CONFLICT';
    const message = reason === 'outcome_unknown'
      ? 'النتيجة غير مؤكدة. قد تكون العملية نُفّذت. لن يعيد أورينت تنفيذها تلقائيًا.'
      : 'تعارض في أدلة التنفيذ. راجع الحالة قبل أي إجراء جديد.';
    return send(res, 409, { ok: false, code, retryable: false, message, task });
  }
  return {
    resume: (req, res, id, principal) => project(res, id, principal, 'resume'),
    resolve: (req, res, id, principal) => project(res, id, principal, 'resolve'),
    task: (req, res, id, principal) => project(res, id, principal, 'task')
  };
};
