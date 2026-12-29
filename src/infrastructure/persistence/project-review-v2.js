'use strict';

// Internal, explicit V2 entry point for dedicated JSON / SQLite stores.
// No startup, runtime resume, lease, approval or tool execution is registered.
const { isDeepStrictEqual: equal } = require('node:util');
const { assertPrincipalTenant } = require('../../core/security/persistence-principal');
const { finishReview, confirmReview } = require('../../core/execution/project-review-v2');
const candidates = new WeakSet();

function ensure(ok) {
  if (!ok) throw Object.assign(new Error('Review not confirmed'), { code: 'PROJECT_REVIEW_UNCONFIRMED' });
}

function guard(current, next) {
  if (current?.status === 'needs_review' || current?.reviewVersion !== undefined ||
      ((next?.status === 'needs_review' || next?.reviewVersion !== undefined) && !candidates.has(next))) {
    throw Object.assign(new Error('Protected review transition'), { code: 'EXECUTION_TERMINAL_CONFLICT' });
  }
}

function read(adapter, id, options) {
  const principal = assertPrincipalTenant(options.persistencePrincipal, options.tenantId);
  ensure(principal.role === 'owner');
  const execution = adapter.executions.findById(id, options);
  ensure(execution?.executionId === id && execution.tenantId === principal.tenantId && execution.userId === principal.userId);
  const checkpoint = adapter.checkpoints.findLatest(id, { ...options, verify: true });
  const key = checkpoint?.snapshot?.steps?.at(-1)?.operationId;
  ensure(typeof key === 'string' && /^[a-f0-9]{64}$/.test(key));
  const reservation = adapter.idempotency.findByKey(key, options);
  return { execution, checkpoint, reservation };
}

async function commit(adapter, start, reason, options) {
  const id = start.executionId;
  const candidate = finishReview(start, reason);
  const persist = () => {
    const { execution, checkpoint, reservation } = read(adapter, id, options);
    ensure(equal(checkpoint.snapshot, start) && execution.status === 'running' && !execution.cancellationRequested);
    // JSON execution summaries omit the live goal. The verified checkpoint
    // contains the full goal. Every field common to both must agree.
    for (const name of Object.keys(start)) {
      if (name === 'goal' && !Object.hasOwn(execution, name)) continue;
      ensure(equal(execution[name], start[name]));
    }
    confirmReview({ execution: candidate, checkpoint: { snapshot: candidate }, reservation });
    candidates.add(candidate);
    try {
      adapter.executions.update(id, candidate, options);
      adapter.checkpoints.save(candidate, { ...options, withinTransaction: true, reason: 'project_review_v2' });
      ensure(equal(confirmReview(read(adapter, id, options)), candidate));
    } finally {
      candidates.delete(candidate);
    }
  };
  if (adapter.health().adapter === 'sqlite') {
    adapter.db.transaction(persist);
  } else if (adapter.health().adapter === 'json') {
    adapter.executions.withLock(() => adapter.idempotency.withLock(() =>
      adapter.withAggregateJournal(1, persist, true)));
  } else {
    ensure(false);
  }
  // A candidate or write acknowledgment alone is never a confirmed review.
  return confirmReview(read(adapter, id, options));
}

module.exports = { guard, read, commit };
