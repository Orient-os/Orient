const AppError = require('../../../core/errors/AppError');
const { ownerProjectOutcome } = require('../../../core/runtime/project-outcome-projection');
const createAgentTaskCreateRoutes = require('./agent-task-create.routes');
const createAgentTaskReadRoutes = require('./agent-task-read.routes');
const createAgentExecutionRoutes = require('./agent-execution.routes');
const createAgentExecutionControlRoutes = require('./agent-execution-control.routes');
const createAgentTaskStreamRoutes = require('./agent-task-stream.routes');

function createAgentRoutes(agentService, { onFinalAnswer = null, onTaskCreated = null } = {}) {
  const read = agentService?.projectReviewReader;
  const review = read ? require('./project-review-v2.routes')({ ...agentService.projectReviewActions, read }) : null;
  function sendHold(req, res, error, id, principal) {
    if (!require('../../../core/execution/project-confirmation').isReviewHold(error)) return false;
    if (!review) throw require('../../../core/execution/project-confirmation').uncertain();
    return review.resume(req, res, id, principal);
  }

  const projectFailureMessages = Object.freeze({
    PROJECT_EXECUTION_ROLLED_BACK: 'Project verification failed and changes were rolled back.',
    PROJECT_EXECUTION_OUTCOME_UNKNOWN: 'Project change outcome could not be verified. Do not retry.'
  });

  async function sendProjectFailure(res, error, executionId, persistencePrincipal) {
    if (!(error instanceof AppError)) return false;
    if (error.confirmation === 'STATUS_UNCONFIRMED') {
      res.writeHead(503, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff', 'X-ORIENT-API-Version': 'v1' });
      res.end(JSON.stringify({ ok: false, code: 'PROJECT_EXECUTION_STATUS_UNCONFIRMED',
        message: 'The project outcome could not be confirmed. Do not retry.', retryable: false }));
      return true;
    }
    const reconciledUnknown = ['IDEMPOTENCY_RECONCILIATION_CONFLICT', 'IDEMPOTENCY_OPERATION_UNKNOWN'].includes(error.code) &&
      error.projectOutcome?.kind === 'unknown';
    const responseCode = reconciledUnknown ? 'PROJECT_EXECUTION_OUTCOME_UNKNOWN' : error.code;
    if (!Object.hasOwn(projectFailureMessages, responseCode)) return false;
    const headers = {
      'Content-Type': 'application/json; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
      'X-ORIENT-API-Version': 'v1'
    };
    const expected = ownerProjectOutcome(error.projectOutcome, 'failed', persistencePrincipal);
    const kind = responseCode === 'PROJECT_EXECUTION_ROLLED_BACK' ? 'rolled_back' : 'unknown';
    let durable;
    if (expected?.kind === kind && typeof executionId === 'string' && executionId === error.executionId) {
      try {
        const status = await agentService.getExecutionStatus(executionId, { persistencePrincipal });
        if (status?.executionId === executionId) durable = ownerProjectOutcome(status.projectOutcome, status.status, persistencePrincipal);
      } catch (_) {
        // Do not assert terminal failure until persistence confirms it.
      }
    }
    if (!durable || JSON.stringify(durable) !== JSON.stringify(expected)) {
      res.writeHead(503, headers);
      res.end(JSON.stringify({ ok: false, code: 'PROJECT_EXECUTION_STATUS_UNCONFIRMED',
        message: 'The project outcome could not be confirmed. Do not retry.', retryable: false }));
    } else {
      res.writeHead(409, headers);
      res.end(JSON.stringify({ ok: false, code: responseCode, message: projectFailureMessages[responseCode], retryable: false,
        task: { id: executionId, status: 'failed', projectOutcome: durable } }));
    }
    return true;
  }

  const taskCreate = createAgentTaskCreateRoutes(agentService, { onTaskCreated, sendProjectFailure });
  const taskRead = createAgentTaskReadRoutes(agentService, { onFinalAnswer, review });
  const execution = createAgentExecutionRoutes(agentService);
  const executionControl = createAgentExecutionControlRoutes(agentService, { sendHold, sendProjectFailure });
  const taskStream = createAgentTaskStreamRoutes(agentService, { onFinalAnswer, review });

  return {
    ...(review ? { review } : {}),
    createTask: taskCreate.createTask,
    tasks: taskRead.tasks,
    task: taskRead.task,
    taskResponse: taskRead.taskResponse,
    taskStream: taskStream.taskStream,
    taskEvents: taskRead.taskEvents,
    executions: execution.executions,
    getApprovalDecision: execution.getApprovalDecision,
    decideApproval: execution.decideApproval,
    pendingApprovals: execution.pendingApprovals,
    events: execution.events,
    status: execution.status,
    approvals: execution.approvals,
    resume: executionControl.resume,
    cancel: executionControl.cancel,
    execute: executionControl.execute
  };
}

module.exports = createAgentRoutes;
