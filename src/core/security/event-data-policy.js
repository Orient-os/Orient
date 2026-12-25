'use strict';

const COMMON_FIELDS = Object.freeze([
  'step',
  'planRevision',
  'operationId',
  'tenantId'
]);

const EVENT_FIELDS = Object.freeze({
  'agent.lifecycle.changed': ['from', 'to'],
  'goal.created': ['id', 'executionId', 'userId', 'workspaceId', 'status', 'createdAt', 'startedAt', 'completedAt'],
  'goal.updated': ['id', 'executionId', 'userId', 'workspaceId', 'status', 'createdAt', 'startedAt', 'completedAt'],
  'goal.started': ['id', 'executionId', 'userId', 'workspaceId', 'status', 'createdAt', 'startedAt', 'completedAt'],
  'goal.resumed': ['id', 'executionId', 'userId', 'workspaceId', 'status', 'createdAt', 'startedAt', 'completedAt'],
  'goal.completed': ['id', 'executionId', 'userId', 'workspaceId', 'status', 'createdAt', 'startedAt', 'completedAt'],
  'goal.failed': ['id', 'executionId', 'userId', 'workspaceId', 'status', 'createdAt', 'startedAt', 'completedAt'],
  'execution.started': ['executionId', 'requestId', 'goalId', 'parentExecutionId', 'userId', 'workspaceId', 'executionVersion'],
  'execution.completed': ['executionId', 'requestId', 'goalId', 'parentExecutionId', 'userId', 'workspaceId', 'executionVersion'],
  'plan.created': ['input', 'plan', 'agentId', 'validation', 'routing', 'replan', 'intent', 'tool', 'confidence'],
  'plan.validated': ['valid', 'steps', 'fingerprint', 'reason'],
  'plan.rejected': ['code', 'reason', 'steps'],
  'plan.generated': ['intent', 'confidence', 'replan'],
  'plan.validation.rejected': ['valid', 'steps', 'resumed'],
  'plan.validation.completed': ['valid', 'steps'],
  'plan.execution_gate.rejected': ['resumed', 'code'],
  'plan.execution_gate.approved': ['schemaVersion', 'verifier', 'verifierVersion', 'identity', 'planSha256', 'verifiedAt', 'verification', 'decision', 'receiptSha256'],
  'decision.created': ['evaluation', 'decision'],
  'evaluation.completed': ['outcome', 'goalProgress', 'confidence', 'reason', 'blockers', 'recommendations', 'nextAction', 'nextInput', 'tool', 'idempotencyReused', 'reconciled'],
  'execution.step.started': ['tool'],
  'execution.step.resumed': ['tool', 'reason'],
  'execution.step.completed': ['tool'],
  'execution.step.failed': ['tool', 'code'],
  'execution.step.skipped': ['reason'],
  'execution.stopped': ['reason', 'maxExecutionMs', 'elapsedMs', 'maxSteps'],
  'execution.circuit.checked': ['tool', 'state', 'failures'],
  'execution.circuit.blocked': ['tool', 'code', 'reason'],
  'execution.circuit.closed': ['tool'],
  'execution.circuit.failure': ['tool', 'failureClass', 'state', 'failures'],
  'execution.attempt.started': ['tool', 'attempt', 'maxAttempts'],
  'execution.attempt.completed': ['tool', 'attempt'],
  'execution.retry.evaluated': ['tool', 'attempt', 'allowed', 'reason', 'failureClass', 'nextAttempt', 'maxAttempts'],
  'execution.retry.scheduled': ['tool', 'failedAttempt', 'nextAttempt', 'maxAttempts', 'reason', 'failureClass'],
  'tool.selected': ['tool'],
  'observation.created': ['tool', 'success'],
  'observations.collected': ['count'],
  'request.understood': ['inputLength'],
  'execution.cancellation.requested': ['reason'],
  'execution.cancellation.observed': ['reason', 'currentStep'],
  'execution.cancelled': ['reason'],
  'execution.failed': ['code'],
  'agent.invocation.authorized': ['invocationId', 'sourceAgentId', 'targetAgentId', 'capability', 'reason'],
  'agent.invocation.denied': ['sourceAgentId', 'targetAgentId', 'capability', 'code', 'reason'],
  'capability.governance.authorized': ['agentId', 'tool', 'capability', 'risk'],
  'capability.governance.denied': ['agentId', 'tool', 'code', 'reason'],
  'authorization.failed': ['tool', 'reason', 'code'],
  'authorization.completed': ['tool', 'authorized', 'capability', 'risk', 'requiresApproval', 'mode'],
  'authorization.reused': ['tool', 'reason'],
  'approval.consumed': ['tool', 'approvalId'],
  'approval.challenge.requested': ['executionId', 'tool', 'capability', 'summaryKind', 'changeCount'],
  'approval.challenge.persisted': ['executionId', 'approvalId', 'tool', 'capability', 'summaryKind', 'changeCount'],
  'approval.challenge.issue_failed': ['executionId', 'code'],
  'approval.recovered': ['approvalId', 'source'],
  'approval.resume.authorized': ['approvalId', 'source'],
  'context.injected': ['tool', 'previousSteps', 'dependsOn'],
  'result.references.resolved': ['tool'],
  'idempotency.checked': ['tool', 'key', 'created'],
  'idempotency.reused': ['tool', 'key'],
  'idempotency.reconciliation_conflict': ['tool', 'key', 'reason'],
  'idempotency.reconciled': ['tool', 'key', 'outcome'],
  'idempotency.reconciliation_required': ['tool', 'key', 'status'],
  'idempotency.rejected': ['tool', 'key', 'status'],
  'idempotency.completed': ['tool', 'key'],
  'idempotency.failed': ['tool', 'key', 'code'],
  'execution.resume.started': ['checkpointId', 'sequence'],
  'execution.resume.state_restored': ['completedSteps', 'stepResults'],
  'dependency.failed': ['dependsOn', 'reason'],
  'dependency.satisfied': ['dependsOn'],
  'agent.boundary.denied': ['agentId', 'capability', 'tool', 'reason'],
  'agent.boundary.authorized': ['agentId', 'capability', 'tool'],
  'replanning.decision': ['action', 'reason', 'confidence', 'target', 'metadata', 'replans', 'resumed'],
  'replanning.executed': ['replans', 'previousPlanIntent', 'nextPlanIntent', 'resumed'],
  'recovery.started': ['error', 'recovery', 'action', 'reason', 'target', 'metadata'],
  'recovery.classification_failed': ['code', 'message'],
  'recovery.completed': ['error', 'recovery', 'action', 'reason', 'target', 'metadata', 'outcome', 'cancellationRequested'],
  'model.planning.fallback': ['code'],
  'model.routing.completed': ['routing'],
  'memory.created': ['memoryId', 'scope', 'category', 'createdAt'],
  'memory.reinforced': ['memoryId', 'reinforcement', 'updatedAt'],
  'memory.conflict.resolved': ['memoryId', 'conflictId', 'resolution'],
  'memory.accessed': ['memoryId', 'scope', 'accessedAt'],
  'memory.consolidated': ['memoryIds', 'createdAt'],
  'memory.archived': ['memoryId', 'archivedAt', 'reason'],
  'workflow.created': ['workflowId', 'userId', 'workspaceId', 'createdAt', 'deadlineAt', 'metadata', 'definition', 'input'],
  'workflow.state.changed': ['workflowId', 'leaseId', 'from', 'to', 'deadlineAt', 'metadata'],
  'workflow.approval.required': ['workflowId', 'leaseId', 'stepId', 'executionId', 'approvalId', 'approvalRequiredAt'],
  'workflow.snapshot.replaced': ['reason', 'snapshot'],
  'workflow.step.running': ['workflowId', 'leaseId', 'stepId', 'attempt'],
  'workflow.step.started': ['workflowId', 'leaseId', 'stepId', 'attempt'],
  'workflow.step.completed': ['workflowId', 'leaseId', 'stepId', 'executionId', 'result'],
  'workflow.step.failed': ['workflowId', 'leaseId', 'stepId', 'error'],
  'workflow.step.retry': ['workflowId', 'leaseId', 'stepId', 'retryAttempt', 'nextAttemptAt', 'retry'],
  'workflow.retry.scheduled': ['workflowId', 'leaseId', 'stepId', 'retryAttempt', 'nextAttemptAt', 'retry'],
  'workflow.recovered': ['workflowId', 'leaseId', 'reason'],
  'workflow.checkpoint.saved': ['workflowId', 'leaseId', 'revision'],
  'workflow.compensation.started': ['workflowId', 'leaseId', 'stepId', 'actionId', 'reason', 'metadata'],
  'workflow.compensation.action': ['workflowId', 'leaseId', 'stepId', 'action', 'actionId'],
  'workflow.compensation.completed': ['workflowId', 'leaseId', 'stepId', 'actionId'],
  'workflow.compensation.failed': ['workflowId', 'leaseId', 'stepId', 'actionId', 'error'],
  'workflow.lease.acquired': ['workflowId', 'leaseId', 'workerId'],
  'workflow.lease.released': ['workflowId', 'leaseId', 'workerId'],
  'workflow.cancelled': ['workflowId', 'leaseId', 'stepId'],
  'workflow.deadline.exceeded': ['workflowId', 'leaseId', 'stepId'],
  'worker.heartbeat.failed': ['workerId', 'error']
});

const PLAN_FIELDS = Object.freeze([
  'intent',
  'tool',
  'input',
  'confidence',
  'reason',
  'steps',
  'agentId',
  'confidenceBasis',
  'routing'
]);

const PLAN_STEP_FIELDS = Object.freeze([
  'step',
  'agentId',
  'capability',
  'memoryScope',
  'tool',
  'input',
  'dependsOn'
]);

function policyError(code, message) {
  const error = new TypeError(message);
  error.code = code;
  return error;
}

function cloneObject(value, label) {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw policyError('EVENT_DATA_INVALID', label + ' must be an object');
  }
  try {
    return structuredClone(value);
  } catch (_) {
    throw policyError('EVENT_DATA_UNCLONEABLE', label + ' cannot be safely copied');
  }
}

function pickFields(source, fields) {
  const output = {};
  for (const field of fields) {
    if (Object.prototype.hasOwnProperty.call(source, field)) {
      output[field] = source[field];
    }
  }
  return output;
}

function sanitizePlanStep(step) {
  if (step === null || step === undefined) return step;
  if (typeof step !== 'object' || Array.isArray(step)) {
    throw policyError('EVENT_PLAN_INVALID', 'Plan step must be an object');
  }
  const output = pickFields(step, PLAN_STEP_FIELDS);
  if (Object.prototype.hasOwnProperty.call(output, 'input')) output.input = null;
  return output;
}

function sanitizePlan(value) {
  if (value === null || value === undefined) return value;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw policyError('EVENT_PLAN_INVALID', 'Plan must be an object');
  }
  const output = pickFields(value, PLAN_FIELDS);
  if (Object.prototype.hasOwnProperty.call(output, 'input')) output.input = null;
  if (Array.isArray(output.steps)) output.steps = output.steps.map(sanitizePlanStep);
  return output;
}

function sanitizeValidation(value) {
  if (value === null || value === undefined) return value;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw policyError('EVENT_VALIDATION_INVALID', 'Plan validation must be an object');
  }
  return pickFields(value, ['valid', 'steps']);
}

function sanitizeRecoveryError(value) {
  if (value === null || value === undefined) return value;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw policyError('EVENT_RECOVERY_ERROR_INVALID', 'Recovery error must be an object');
  }
  const output = pickFields(value, ['name', 'message', 'code']);
  if (Object.prototype.hasOwnProperty.call(output, 'message')) output.message = '[redacted]';
  return output;
}

const SAFE_FAILURE_CODES = new Set([
  'EXECUTION_FAILED', 'TOOL_TIMEOUT', 'TOOL_EXECUTION_FAILED', 'WORKFLOW_STEP_FAILED',
  'WORKFLOW_STEP_TIMEOUT', 'COMPENSATION_FAILED', 'EXECUTION_TIMEOUT', 'EXECUTION_CANCELLED',
  'EXECUTION_STEP_TIMEOUT', 'CIRCUIT_OPEN', 'APPROVAL_REQUIRED', 'APPROVAL_EXPIRED',
  'TOOL_NOT_REGISTERED', 'TOOL_NOT_AUTHORIZED', 'TOOL_EXECUTION_AUTHORIZATION_REQUIRED',
  'ACTION_AUDIT_UNAVAILABLE', 'RESOURCE_LIMITS_UNAVAILABLE', 'WORKSPACE_PATH_FORBIDDEN',
  'EACCES', 'EPERM', 'ENOENT', 'ENOSPC', 'ETIMEDOUT'
]);

function safeFailureCode(code, fallback) {
  return SAFE_FAILURE_CODES.has(code) ? code : fallback;
}

function sanitizeWorkflowStepError(error) {
  if (!error) return null;
  return { code: safeFailureCode(error.code, 'WORKFLOW_STEP_FAILED'), message: '[redacted]' };
}

function sanitizeWorkflowSnapshotErrors(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return snapshot;
  let output = snapshot;
  if (snapshot.steps && typeof snapshot.steps === 'object') {
    const steps = {};
    for (const [id, step] of Object.entries(snapshot.steps)) {
      steps[id] = step && typeof step === 'object' && step.error
        ? { ...step, error: sanitizeWorkflowStepError(step.error) }
        : step;
    }
    output = { ...output, steps };
  }
  if (snapshot.retry && typeof snapshot.retry === 'object' && snapshot.retry.lastError) {
    output = { ...output, retry: { ...snapshot.retry, lastError: sanitizeWorkflowStepError(snapshot.retry.lastError) } };
  }
  if (snapshot.compensation && typeof snapshot.compensation === 'object' && snapshot.compensation.lastError) {
    output = { ...output, compensation: { ...snapshot.compensation, lastError: sanitizeWorkflowStepError(snapshot.compensation.lastError) } };
  }
  return output;
}

function applyEventDataPolicy(type, data = {}) {
  if (typeof type !== 'string' || !Object.prototype.hasOwnProperty.call(EVENT_FIELDS, type)) {
    throw policyError('EVENT_TYPE_UNSUPPORTED', 'Event type is not covered by the event data policy');
  }

  const source = cloneObject(data, 'Event data');
  const output = pickFields(source, [...COMMON_FIELDS, ...EVENT_FIELDS[type]]);

  if (type === 'execution.failed') {
    output.code = safeFailureCode(source.code, 'EXECUTION_FAILED');
  }

  if (type === 'workflow.step.failed') {
    output.error = sanitizeWorkflowStepError(source.error);
  }

  if (type === 'workflow.snapshot.replaced' && output.snapshot) {
    delete output.snapshot.input;
    for (const step of Object.values(output.snapshot.steps || {})) {
      if (step?.error) step.error = sanitizeWorkflowStepError(step.error);
    }
  }

  if (type === 'plan.created') {
    if (Object.prototype.hasOwnProperty.call(output, 'input')) output.input = null;
    if (Object.prototype.hasOwnProperty.call(output, 'plan')) output.plan = sanitizePlan(output.plan);
    if (Object.prototype.hasOwnProperty.call(output, 'validation')) {
      output.validation = sanitizeValidation(output.validation);
    }
  }

  if (type === 'recovery.started' && Object.prototype.hasOwnProperty.call(output, 'error')) {
    output.error = sanitizeRecoveryError(output.error);
  }

  return output;
}

function sanitizeLoggerMeta(meta = {}) {
  let source;
  try {
    source = cloneObject(meta, 'Logger metadata');
  } catch (_) {
    return {};
  }

  const allowed = pickFields(source, [
    'code',
    'statusCode',
    'recordType',
    'recordId',
    'executionId',
    'goalId',
    'step',
    'planRevision',
    'operationId',
    'tenantId'
  ]);

  const output = {};
  for (const [key, value] of Object.entries(allowed)) {
    if (value === null || typeof value === 'boolean') output[key] = value;
    else if (typeof value === 'number' && Number.isFinite(value)) output[key] = value;
    else if (typeof value === 'string') output[key] = value.slice(0, 160);
  }
  return output;
}

module.exports = Object.freeze({
  applyEventDataPolicy,
  sanitizeWorkflowStepError,
  sanitizeWorkflowSnapshotErrors,
  sanitizeLoggerMeta
});
