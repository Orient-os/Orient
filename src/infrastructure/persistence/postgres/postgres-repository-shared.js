const { assertExpected, checkDecision, validateCheckpoint, requireMatch } = require('../project-decision');
const crypto = require('crypto');
const { sanitizeWorkflowSnapshotErrors } = require('../../../core/security/event-data-policy');

const TERMINAL_EXECUTION_STATUSES = ['completed', 'failed', 'cancelled'];

function terminalOutcome(execution) {
  const terminalEvents = (Array.isArray(execution.events) ? execution.events : [])
    .filter(event => ['execution.completed', 'execution.failed', 'execution.cancelled'].includes(event?.type))
    .map(event => ({ type: event.type, data: event.data || {} }));
  const failedSteps = execution.status === 'failed'
    ? (Array.isArray(execution.steps) ? execution.steps : [])
        .filter(step => step?.status === 'failed')
        .map(step => ({
          step: step.step,
          planRevision: step.planRevision || 1,
          tool: step.tool || null,
          error: step.error || null
        }))
    : [];

  const outcome = {
    status: execution.status,
    result: execution.result ?? null,
    completedAt: execution.completedAt ?? null,
    cancellationRequested: Boolean(execution.cancellationRequested),
    cancellationReason: execution.cancellationReason ?? null,
    terminalEvents,
    failureDetails: execution.status === 'failed'
      ? {
          errors: execution.agentState?.errors || [],
          failedSteps
        }
      : null
  };

  // Compare the persisted JSON representation, not transient undefined values
  // or runtime-only object details that disappear at the storage boundary.
  return JSON.parse(JSON.stringify(outcome));
}

function terminalConflict(currentStatus, requestedStatus) {
  const error = new Error(`Execution is already terminal (${currentStatus}) and rejects conflicting outcome ${requestedStatus}`);
  error.code = 'EXECUTION_TERMINAL_CONFLICT';
  error.status = 409;
  return error;
}
const { isDeepStrictEqual } = require('node:util');
const { assertExecutionIdentityUnchanged, preserveExecutionIdentity } = require('../execution-identity');
const { assertStepStartPrincipal, assertConsumableStepApproval } = require('../approval-step-start');
const { validateAcknowledgement, prepareAcknowledgement } = require('../workflow-outbox-utils');
const { assertPersistencePrincipal, assertPrincipalTenant, assertRecordBelongsToPrincipal } = require('../../../core/security/persistence-principal');
const { assertWorkerPersistencePrincipal } = require('../../../core/security/worker-persistence-principal');
const { PostgresDatabase } = require('./postgres-database');
const PostgresTenantQuotaRepository = require('./postgres-tenant-quota-repository');
const PostgresWorkerRegistryRepository = require('./postgres-worker-registry-repository');
const PostgresOwnerChatConversationRepository = require('./postgres-owner-chat-conversation-repository');
const PostgresOwnerWorkProfileRepository = require('./postgres-owner-work-profile-repository');

function tenantOrLocal(value) {
  return value || 'local';
}

function resolveTenantId(tenantId, persistencePrincipal = null) {
  return tenantId ? tenantOrLocal(tenantId) : (persistencePrincipal?.tenantId || null);
}

function assertTenant(actual, expected, label) {
  if (expected && actual !== expected) {
    const error = new Error(`${label} tenant mismatch`);
    error.code = 'TENANT_PERSISTENCE_MISMATCH';
    throw error;
  }
}

async function withPersistencePrincipal(db, persistencePrincipal, tenantId, label, work) {
  if (!persistencePrincipal) return work({ query: (sql, values) => db.query(sql, values) });
  const principal = assertPersistencePrincipal(persistencePrincipal);
  const effectiveTenant = resolveTenantId(tenantId, principal);
  assertTenant(principal.tenantId, effectiveTenant, label);
  if (typeof db.transactionWithPrincipal !== 'function') {
    throw Object.assign(new Error('Principal-scoped PostgreSQL transactions are required'), {
      code: 'PRINCIPAL_TRANSACTION_REQUIRED'
    });
  }
  return db.transactionWithPrincipal(principal, work);
}

// These SQL fragments are composed only from fixed repository columns and
// parameter positions. Exact JSON string equality rejects numeric/boolean/object
// identities instead of coercing them through ->>. Null and empty legacy fields
// are absent, but a caller must have at least one explicitly matching identity.
function matchingJsonIdentity(fields, parameter, { required = true } = {}) {
  const expected = `to_jsonb(${parameter}::text)`;
  const compatible = fields.map(field =>
    `(${field} IS NULL OR ${field} = 'null'::jsonb OR ${field} = '""'::jsonb OR ${field} = ${expected})`);
  if (required) compatible.push(`(${fields.map(field => `${field} = ${expected}`).join(' OR ')})`);
  return '(' + compatible.join(' AND ') + ')';
}

function optionalJsonObject(field) {
  return `(${field} IS NULL OR ${field} = 'null'::jsonb OR jsonb_typeof(${field}) = 'object')`;
}

function executionCallerReadPredicate(payload, tenantParameter, userParameter) {
  return [
    `jsonb_typeof(${payload}) = 'object'`,
    optionalJsonObject(`${payload}->'metadata'`),
    matchingJsonIdentity([`${payload}->'tenantId'`, `${payload}#>'{metadata,tenantId}'`], tenantParameter, { required: false }),
    matchingJsonIdentity([`${payload}->'userId'`, `${payload}#>'{metadata,userId}'`], userParameter)
  ].join(' AND ');
}

function eventCallerReadPredicate(payload, tenantParameter, userParameter) {
  return [
    `jsonb_typeof(${payload}) = 'object'`,
    optionalJsonObject(`${payload}->'data'`),
    optionalJsonObject(`${payload}#>'{data,metadata}'`),
    matchingJsonIdentity([`${payload}->'tenantId'`, `${payload}#>'{data,tenantId}'`, `${payload}#>'{data,metadata,tenantId}'`], tenantParameter, { required: false }),
    matchingJsonIdentity([`${payload}->'userId'`, `${payload}#>'{data,userId}'`, `${payload}#>'{data,metadata,userId}'`], userParameter)
  ].join(' AND ');
}

module.exports = {
  assertExpected,
  checkDecision,
  validateCheckpoint,
  requireMatch,
  crypto,
  sanitizeWorkflowSnapshotErrors,
  TERMINAL_EXECUTION_STATUSES,
  terminalOutcome,
  terminalConflict,
  isDeepStrictEqual,
  assertExecutionIdentityUnchanged,
  preserveExecutionIdentity,
  assertStepStartPrincipal,
  assertConsumableStepApproval,
  validateAcknowledgement,
  prepareAcknowledgement,
  assertPersistencePrincipal,
  assertPrincipalTenant,
  assertRecordBelongsToPrincipal,
  assertWorkerPersistencePrincipal,
  PostgresDatabase,
  PostgresTenantQuotaRepository,
  PostgresWorkerRegistryRepository,
  PostgresOwnerChatConversationRepository,
  PostgresOwnerWorkProfileRepository,
  tenantOrLocal,
  resolveTenantId,
  assertTenant,
  withPersistencePrincipal,
  executionCallerReadPredicate,
  eventCallerReadPredicate,
};
