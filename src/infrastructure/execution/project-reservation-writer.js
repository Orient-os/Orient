'use strict';

const { randomUUID } = require('node:crypto');
const { isDeepStrictEqual: equal } = require('node:util');
const { assertUserPersistencePrincipal } = require('../../core/security/persistence-principal');
const { bindProjectScope } = require('./project-evidence-reader');
const { belongsTo, readyEpoch } = require('./project-reservation-reader');
const { validId, validRevision } = require('./project-reservation-stamp');
const { identifier, proof, canTransfer, permitted } = require('./project-reservation-owner');
const { encode, requireStorage, object } = require('./project-reservation-values');
const { bindStorage } = require('./project-reservation-storage');

const denied = Object.freeze({ kind: 'denied' });
const conflict = Object.freeze({ kind: 'conflict' });
const unavailable = Object.freeze({ kind: 'unconfirmed', retryable: false });
const now = () => new Date().toISOString();

function fresh(request, grant, identity) {
  if (grant.fresh !== true) return denied;
  const { scope, attemptId, executorId } = request;
  return { kind: 'created', next: {
    ...scope, key: scope.operationId, id: randomUUID(), revision: 1,
    startedAt: now(), status: 'running', phase: 'reserved', result: null, error: null, completedAt: null,
    owner: { attemptId, executorId, authority: 1, mode: 'execution', proof: identity }
  } };
}

function approvedSettlement(input) {
  try {
    const copy = JSON.parse(encode(input));
    if (copy.action === 'complete' && object(copy.result) &&
        equal(copy, { action: 'complete', result: copy.result })) return copy;
    if (equal(copy, { action: 'fail', code: 'TOOL_FAILED' })) return copy;
  } catch { /* No authority to settle malformed data. */ }
  return null;
}

function transfer(source, request, grant, identity, row, target) {
  if (row.id !== target.id || row.revision !== target.revision || row.status !== 'running') return conflict;
  const { owner, phase } = row;
  const { attemptId, executorId, scope } = request;
  if (!Object.keys(scope).every(k => row[k] === scope[k]) ||
      !['reserved', 'dispatched', 'reconciling'].includes(phase) ||
      owner?.attemptId !== attemptId || !identifier(owner.executorId) || owner.executorId === executorId ||
      !validRevision(owner.authority) || !validRevision(owner.authority + 1) ||
      !validRevision(row.revision + 1) || !identifier(row.startedAt) ||
      row.result !== null || row.completedAt !== null || row.error !== null ||
      !canTransfer(source, owner.proof, identity, grant)) return denied;
  const settlement = approvedSettlement(grant.settlement);
  if (!settlement) return denied;
  return { kind: 'committed', settlement, next: { ...row, revision: row.revision + 1, phase: 'reconciling',
    owner: { attemptId, executorId, mode: 'settlement', authority: owner.authority + 1, proof: identity } } };
}

function advance(row, held, transition, grant, identity) {
  const { expected, settlement } = held;
  const { action, result } = transition;
  if (!equal(expected.owner.proof, identity)) return denied;
  if (action === 'dispatch' || action === 'cancel') {
    if (expected.phase !== 'reserved' || (action === 'dispatch' && !equal(expected, row))) return conflict;
  } else if (!['dispatched', 'reconciling'].includes(expected.phase)) return conflict;
  if (settlement && (!equal(settlement, transition) || !equal(approvedSettlement(grant.settlement), settlement))) {
    return denied;
  }
  const revision = expected.revision + 1;
  if (!validRevision(revision)) return conflict;
  if (action === 'dispatch') {
    if (grant.dispatchAllowed !== true) return denied;
    return { kind: 'committed', next: { ...expected, phase: 'dispatched', revision } };
  }
  const next = { ...expected, revision, phase: 'terminal', completedAt: now(),
    status: action === 'complete' ? 'completed' : 'failed' };
  if (action === 'cancel') next.disposition = 'cancelled_before_effect';
  if (action === 'fail') next.error = { code: transition.code };
  if (action === 'complete') next.result = result;
  if (!equal(row, expected)) {
    if (identifier(row.completedAt) && equal(row, { ...next, completedAt: row.completedAt })) {
      return { kind: 'already_committed' };
    }
    return conflict;
  }
  if (action === 'cancel' && grant.cancelConfirmed !== true) return denied;
  return { kind: 'committed', next };
}

// Internal only. authorize must bind the persisted attempt, execution gate and
// generation under the local runtime lock or the supplied transaction's row locks.
// Transfer additionally requires a specific independently verified settlement.
function createReservationWriter({ context, principal, source, attemptId, executorId, authorize }) {
  const claims = new WeakMap();
  let scope, transact;
  try {
    const user = assertUserPersistencePrincipal(principal);
    const bound = bindProjectScope(context);
    if (bound && bound.userId === user.userId && bound.tenantId === user.tenantId &&
        identifier(attemptId) && identifier(executorId)) scope = bound;
  } catch { scope = null; }
  const store = Object.freeze({ ...source });
  try {
    if (scope && readyEpoch(store, store.storeId)) transact = bindStorage(store, principal, authorize);
  } catch { transact = null; }

  async function apply(action, claim, value) {
    if (!scope) return denied;
    if (!transact) return unavailable;
    const held = claims.get(claim);
    if (held?.uncertain) return unavailable;
    if (!held && !['begin', 'takeover'].includes(action)) return denied;
    const request = Object.freeze({ action, scope, attemptId, executorId });
    const transition = { action };
    let target;
    try {
      if (action === 'complete') transition.result = JSON.parse(encode(value));
      if (action === 'fail') {
        if (value !== 'TOOL_FAILED') return denied;
        transition.code = value;
      }
      if (action === 'takeover') {
        target = { id: value.id, revision: value.revision };
        if (!validId(target.id) || !validRevision(target.revision)) return denied;
      }
    } catch { return denied; }

    function decide(row, grant) {
      requireStorage(readyEpoch(grant, store.storeId) === store.epoch);
      if (!permitted(request, grant)) return denied;
      const identity = proof(store, grant);
      if (!identity || (row !== null && !belongsTo(row, scope))) return denied;
      if (action === 'begin') return row === null ? fresh(request, grant, identity) : { kind: 'exists' };
      if (!row) return conflict;
      if (target) return transfer(store, request, grant, identity, row, target);
      return advance(row, held, transition, grant, identity);
    }

    // Do not replay writes after an uncertain commit. A new protected snapshot
    // can corroborate a terminal result, never issue a dispatch or ownership claim.
    let intended;
    function prepare(row, grant) {
      const decision = decide(row, grant);
      intended = decision.next;
      return decision;
    }
    try {
      const decision = await transact(request, prepare);
      const { kind, next, settlement } = decision;
      if (next?.status === 'running') {
        const token = Object.freeze({});
        claims.set(token, { expected: next, settlement });
        return Object.freeze({ kind, claim: token });
      }
      return Object.freeze({ kind });
    } catch {
      if (!intended) return unavailable;
      if (held) held.uncertain = true;
      try {
        const confirmed = await transact(request, (row, grant) => {
          if (readyEpoch(grant, store.storeId) !== store.epoch || !permitted(request, grant) ||
              !equal(proof(store, grant), intended.owner.proof) || !equal(row, intended)) return unavailable;
          return intended.phase === 'terminal' ? { kind: 'already_committed' } : unavailable;
        });
        if (held && confirmed.kind === 'already_committed') held.uncertain = false;
        return confirmed;
      } catch { return unavailable; }
    }
  }
  return Object.freeze({
    begin: () => apply('begin'),
    takeover: target => apply('takeover', null, target),
    dispatch: claim => apply('dispatch', claim),
    cancel: claim => apply('cancel', claim),
    complete: (claim, result) => apply('complete', claim, result),
    fail: (claim, code) => apply('fail', claim, code)
  });
}

module.exports = { createReservationWriter };
