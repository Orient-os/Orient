'use strict';

const { randomUUID } = require('node:crypto');
const { isDeepStrictEqual: equal } = require('node:util');
const { processIdentity } = require('../backup/maintenance-lock');
const { validId, validRevision } = require('./project-reservation-stamp');

const lifetimes = new WeakMap();
const identifier = v => typeof v === 'string' && v.length > 0 && v.length <= 200 && v.trim() === v;
function proof(source, grant) {
  if (source.kind === 'postgres') {
    const { leaseId, version, fencingToken } = grant;
    if (!identifier(leaseId) || !validRevision(version) || !validRevision(fencingToken)) return null;
    return { leaseId, version, fencingToken };
  }
  const lock = source.maintenanceLock;
  if (!lifetimes.has(lock)) lifetimes.set(lock, randomUUID());
  return { ...processIdentity(), runtimeId: lifetimes.get(lock) };
}

function localTransfer(old, current, handoff) {
  if (!old || !validId(old.runtimeId) || old.host !== current.host ||
      !validId(old.bootId) || !validRevision(old.pid) || old.pid > 4194304 ||
      typeof old.startTime !== 'string' || !/^(0|[1-9]\d{0,19})$/.test(old.startTime) ||
      !identifier(old.pidNamespace) || !/^pid:\[\d+\]$/.test(old.pidNamespace)) return false;
  if (old.bootId !== current.bootId) return true;
  if (old.pidNamespace !== current.pidNamespace) return false;
  if (old.pid === current.pid && old.startTime === current.startTime) return handoff === true;
  try {
    const live = processIdentity(old.pid);
    return live.host === old.host && live.bootId === old.bootId &&
      live.pidNamespace === old.pidNamespace && live.startTime !== old.startTime;
  } catch (error) {
    return error.code === 'BACKUP_PROCESS_GONE';
  }
}

function canTransfer(source, old, current, grant) {
  if (source.kind !== 'postgres') return localTransfer(old, current, grant.handoff);
  return grant.handoff === true && identifier(old?.leaseId) && validRevision(old.version) &&
    validRevision(old.fencingToken) && current.fencingToken > old.fencingToken &&
    (old.leaseId !== current.leaseId || current.version > old.version);
}

function permitted(request, grant) {
  return grant?.granted === true && grant.attemptId === request.attemptId &&
    grant.executorId === request.executorId && grant.action === request.action && equal(grant.scope, request.scope);
}

module.exports = { identifier, proof, canTransfer, permitted };
