'use strict';

const { assertUserPersistencePrincipal } = require('../../core/security/persistence-principal');
const { validId, validRevision, reservationStamp } = require('./project-reservation-stamp');
const { readSnapshot } = require('./project-reservation-source');

const text = v => typeof v === 'string' && v.trim().length > 0;
const digest = v => typeof v === 'string' && v.length === 64 && /^[0-9a-f]+$/.test(v);
const required = ['tenantId', 'operationId', 'executionId', 'step', 'planRevision', 'tool'];
const optional = ['userId', 'workspaceId', 'changeSetHash'];
const bindings = [...required, ...optional];
const object = v => !!v && typeof v === 'object' && !Array.isArray(v);

function matchesRequest(scope, principal, request) {
  const { tenantId, operationId } = scope;
  return object(request) && Object.isFrozen(request) &&
    request.tenantId === tenantId && request.operationId === operationId &&
    text(tenantId) && tenantId.length <= 128 && !tenantId.includes('\0') &&
    principal.tenantId === tenantId && principal.userId === scope.userId &&
    text(scope.executionId) && scope.tool === 'project.execute_change' &&
    validRevision(scope.step) && validRevision(scope.planRevision) &&
    digest(operationId) && digest(scope.workspaceId) && digest(scope.changeSetHash);
}

function belongsTo(row, scope) {
  if (!object(row) || row.key !== scope.operationId ||
      !required.every(key => Object.hasOwn(row, key) && row[key] === scope[key])) return false;
  if (Object.hasOwn(row, 'metadata') && !object(row.metadata)) return false;
  if (!optional.every(key => !Object.hasOwn(row, key) || row[key] === scope[key])) return false;
  return !row.metadata || bindings.every(key =>
    !Object.hasOwn(row.metadata, key) || row.metadata[key] === scope[key]);
}

function project(snapshot, scope, epoch) {
  if (snapshot === null || snapshot.key !== scope.operationId ||
      (Object.hasOwn(snapshot, 'tenantId') && snapshot.tenantId !== scope.tenantId)) return null;
  const row = snapshot.record;
  if (!belongsTo(row, scope)) return null;
  if (Object.hasOwn(snapshot, 'status') && (!text(snapshot.status) || snapshot.status !== row.status)) {
    throw new Error('Inconsistent reservation status');
  }
  // Older reservations still block replay. A lookup cannot upgrade them.
  if (!Object.hasOwn(row, 'id') || !Object.hasOwn(row, 'revision')) return null;
  const stamp = reservationStamp(epoch, row.id, row.revision);
  const { tenantId, operationId, executionId, planRevision, step, tool } = scope;
  return Object.freeze({ key: operationId, tenantId, operationId, executionId, planRevision, step, tool, stamp });
}

function readyEpoch(state, storeId) {
  if (!text(storeId) || state?.storeId !== storeId || state.ready !== true || !validId(state.epoch)) {
    throw new Error('Store not ready');
  }
  return state.epoch;
}

// Internal, request-bound port. Only the trusted service supplies an owned
// attempt and the registered handle. Neither callback may initialize storage.
// No default epoch, unscoped connection, or production registration.
function createReservationReader({ scope, principal, storeId, readGeneration, currentSource }) {
  const owned = Object.freeze({ ...scope });
  return async function readDurableReservation(request) {
    try {
      if (!matchesRequest(owned, assertUserPersistencePrincipal(principal), request)) return null;
      const epoch = readyEpoch(await readGeneration(), storeId);
      const source = await currentSource();
      if (source.storeId !== storeId || source.epoch !== epoch) throw new Error('Stale handle');
      const snapshot = await readSnapshot(source, principal, owned.operationId);
      if (readyEpoch(await readGeneration(), storeId) !== epoch ||
          source.storeId !== storeId || source.epoch !== epoch) throw new Error('Generation changed');
      return project(snapshot, owned, epoch);
    } catch {
      throw new Error('Reservation unavailable');
    }
  };
}

module.exports = { createReservationReader, belongsTo, readyEpoch };
