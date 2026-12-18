'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { resolveRecordUserId } = require('../../../core/security/persistence-principal');

const RECORD_PATHS = Object.freeze({
  executions: [['userId'], ['metadata', 'userId']],
  events: [['data', 'userId'], ['userId'], ['data', 'metadata', 'userId']],
  approvals: [['userId'], ['metadata', 'userId']],
  checkpoints: [['snapshot', 'userId'], ['snapshot', 'metadata', 'userId']]
});

function fail(message, code) {
  throw Object.assign(new Error(message), { code });
}

function reassignJsonRecord({
  filePath,
  kind,
  recordId,
  targetUserId,
  confirmation,
  reason
} = {}) {
  if (!RECORD_PATHS[kind]) fail('Unsupported JSON record kind', 'JSON_REASSIGN_KIND_INVALID');
  if (typeof filePath !== 'string' || !path.isAbsolute(filePath)) {
    fail('An absolute JSON file path is required', 'JSON_REASSIGN_PATH_INVALID');
  }
  if (typeof recordId !== 'string' || !recordId.trim()) {
    fail('An exact record id is required', 'JSON_REASSIGN_RECORD_ID_REQUIRED');
  }
  if (typeof targetUserId !== 'string' || !targetUserId.trim()) {
    fail('An explicit target userId is required', 'JSON_REASSIGN_TARGET_REQUIRED');
  }
  if (confirmation !== `REASSIGN:${recordId}:${targetUserId}`) {
    fail('Explicit reassignment confirmation is required', 'JSON_REASSIGN_CONFIRMATION_REQUIRED');
  }
  if (typeof reason !== 'string' || reason.trim().length < 10) {
    fail('A reassignment reason of at least 10 characters is required', 'JSON_REASSIGN_REASON_REQUIRED');
  }

  const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  const isArray = Array.isArray(parsed);
  const record = isArray
    ? parsed.find(item => item?.id === recordId || item?.executionId === recordId ||
        item?.approvalId === recordId)
    : parsed[recordId];
  if (!record) fail('The exact record was not found', 'JSON_REASSIGN_RECORD_NOT_FOUND');

  const currentUserId = resolveRecordUserId(record, RECORD_PATHS[kind]);
  if (currentUserId) fail('Only unowned records may be explicitly reassigned', 'JSON_REASSIGN_ALREADY_OWNED');

  if (kind === 'events') record.data = { ...(record.data || {}), userId: targetUserId };
  else if (kind === 'checkpoints') record.snapshot = { ...(record.snapshot || {}), userId: targetUserId };
  else record.userId = targetUserId;
  record.reassignment = {
    targetUserId,
    reason: reason.trim(),
    reassignedAt: new Date().toISOString()
  };

  const temporaryFile = `${filePath}.reassign.${process.pid}.${Date.now()}`;
  fs.writeFileSync(temporaryFile, JSON.stringify(parsed, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(temporaryFile, filePath);
  return JSON.parse(JSON.stringify(record));
}

module.exports = { reassignJsonRecord };
