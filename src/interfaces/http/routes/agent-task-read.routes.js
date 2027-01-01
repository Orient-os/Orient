const AppError = require('../../../core/errors/AppError');
const { ownerProjectOutcome, projectOutcomeFields, projectReviewFields } = require('../../../core/runtime/project-outcome-projection');
const { createRuntimeResponseV1, MAX_ASSISTANT_TEXT_CHARS } = require('../contracts/runtime-response.v1');

function createAgentTaskReadRoutes(agentService, { onFinalAnswer, review }) {
  return {
    async tasks(req, res, persistencePrincipal = null, personal = null) {
      const url = new URL(req.url, 'http://localhost');
      const limitValue = url.searchParams.get('limit');
      const offsetValue = url.searchParams.get('offset');
      const limit = limitValue === null ? 20 : Number(limitValue);
      const offset = offsetValue === null ? 0 : Number(offsetValue);
      if (!Number.isInteger(limit) || limit < 1 || limit > 100 ||
          !Number.isInteger(offset) || offset < 0 || offset > 10000) {
        throw new AppError('Invalid task pagination', 400, 'VALIDATION_ERROR');
      }

      const result = await agentService.listExecutionSummaries({ limit, offset,
        ...(personal ? { personalStatus: true } : {}),
        ...(persistencePrincipal ? { persistencePrincipal } : {}) });
      if (personal && !personal.current()) {
        res.writeHead(401, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ code: 'USER_AUTH_REQUIRED' }));
        return;
      }
      const tasks = (result.executions || []).map(execution => personal ? ({
        id: execution.executionId, status: execution.status, updatedAt: execution.updatedAt
      }) : ({
        ...projectReviewFields(execution.review, execution.status, persistencePrincipal, true),
        ...projectOutcomeFields(execution.projectOutcome, execution.status, persistencePrincipal),
        id: execution.executionId,
        status: execution.status,
        currentStep: execution.currentStep ?? null,
        createdAt: execution.startedAt || null,
        updatedAt: execution.updatedAt || null,
        completedAt: execution.completedAt || null,
        cancellationRequested: Boolean(execution.cancellationRequested),
        version: execution.status === 'needs_review' ? 2 : 1
      }));
      const apiVersion = tasks.some(task => task.version === 2) ? 'v2' : 'v1';

      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
        'X-ORIENT-API-Version': apiVersion
      });
      res.end(JSON.stringify({
        apiVersion,
        items: tasks,
        page: { limit: result.limit, offset: result.offset, total: result.total }
      }));
    },

    async task(req, res, executionId, persistencePrincipal = null) {
      let result;
      try {
        result = await agentService.getExecutionStatus(executionId, persistencePrincipal
          ? { persistencePrincipal, includeProjectAuditSummary: true } : {});
      } catch (error) {
        if (error?.code === 'EXECUTION_NOT_FOUND') {
          throw new AppError('Task not found', 404, 'EXECUTION_NOT_FOUND');
        }
        throw error;
      }
      if (review && result.status === 'needs_review') return review.task(req, res, executionId, persistencePrincipal);
      // Deliberately omit tenant identifiers and raw execution results from the
      // cross-device task summary. Detailed output requires a separately governed API.
      const task = {
        ...projectReviewFields(result.review, result.status, persistencePrincipal, true),
        ...projectOutcomeFields(result.projectOutcome, result.status, persistencePrincipal),
        ...(persistencePrincipal && result.projectAudit === true ? {
          projectAudit: true,
          ...(result.projectAuditSummary ? { projectAuditSummary: result.projectAuditSummary } : {})
        } : {}),
        id: result.executionId,
        status: result.status,
        currentStep: result.currentStep ?? null,
        createdAt: result.startedAt || null,
        updatedAt: result.updatedAt || null,
        completedAt: result.completedAt || null,
        cancellationRequested: Boolean(result.cancellationRequested),
        agentLifecycle: result.agentLifecycle || null,
        version: 1
      };
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
        'X-ORIENT-API-Version': 'v1'
      });
      res.end(JSON.stringify({ apiVersion: 'v1', task }));
    },

    async taskResponse(req, res, executionId, persistencePrincipal = null) {
      const result = await agentService.getExecutionStatus(executionId, persistencePrincipal ? { persistencePrincipal } : {});
      if (review && result.status === 'needs_review') return review.task(req, res, executionId, persistencePrincipal);
      const events = await agentService.getExecutionEvents(executionId, { limit: 100, ...(persistencePrincipal ? { persistencePrincipal } : {}) });
      const approvals = typeof agentService.getExecutionApprovals === 'function'
        ? await agentService.getExecutionApprovals(executionId, persistencePrincipal ? { persistencePrincipal } : {})
        : [];
      const evidenceReferences = (Array.isArray(events) ? events : [])
        .filter(event => typeof event?.id === 'string' && event.id.length > 0)
        .slice(-100)
        .map(event => ({
          id: event.id,
          type: 'runtime.event',
          label: typeof event.type === 'string' ? event.type.replace(/[\r\n\0]/g, '').slice(0, 200) : null
        }));
      // The service returns only a validated, durable final answer; raw execution
      // results, plans, inputs, observations, and tool payloads never leave this boundary.
      const projectOutcome = ownerProjectOutcome(result.projectOutcome, result.status, persistencePrincipal);
      if (projectOutcome?.receiptRef) {
        if (evidenceReferences.length === 100) evidenceReferences.shift();
        evidenceReferences.push({ id: projectOutcome.receiptRef, type: 'project.operation_receipt', label: null });
      }
      let finalAnswer = { text: null, status: (result.status === 'completed' || projectOutcome && result.status === 'failed') ? 'unavailable' : 'pending' };
      if (result.status === 'completed' && typeof agentService.getFinalAnswer === 'function') {
        const candidate = await agentService.getFinalAnswer(executionId, persistencePrincipal ? { persistencePrincipal } : {});
        // Treat the persistence adapter as a trust boundary too: malformed,
        // empty, or oversized answers must not turn a completed task into a 500
        // or leak an unvalidated value into the public response contract.
        if (candidate && typeof candidate === 'object' && !Array.isArray(candidate) &&
            typeof candidate.text === 'string' && candidate.text.trim() &&
            candidate.text.length <= MAX_ASSISTANT_TEXT_CHARS) {
          finalAnswer = { text: candidate.text, status: 'available' };
        }
      }
      if (result.status === 'completed' && finalAnswer.status === 'available' &&
          typeof onFinalAnswer === 'function') {
        await onFinalAnswer({ executionId, text: finalAnswer.text, ...(persistencePrincipal ? { persistencePrincipal } : {}) });
      }
      const response = createRuntimeResponseV1({
        assistantText: finalAnswer.text,
        assistantStatus: finalAnswer.status,
        taskId: result.executionId,
        status: result.status,
        projectOutcome,
        evidenceReferences,
        approvalRequired: Array.isArray(approvals) && approvals.length > 0
      });
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
        'X-ORIENT-API-Version': 'v1'
      });
      res.end(JSON.stringify(response));
    },

    async taskEvents(req, res, executionId, persistencePrincipal = null) {
      const url = new URL(req.url, 'http://localhost');
      const limitValue = url.searchParams.get('limit');
      const after = url.searchParams.get('after');
      const limit = limitValue === null ? 50 : Number(limitValue);
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
        throw new AppError('Invalid task event pagination', 400, 'VALIDATION_ERROR');
      }
      if (after !== null && (after.length < 1 || after.length > 200 || /[\r\n\0]/.test(after))) {
        throw new AppError('Invalid task event cursor', 400, 'VALIDATION_ERROR');
      }

      // The service scopes the execution and its events to the runtime tenant.
      // Only the newest 200 events are currently retrievable; if a cursor falls
      // outside that window, report a gap instead of silently skipping history.
      let events;
      try {
        events = await agentService.getExecutionEvents(executionId, { limit: 200, ...(persistencePrincipal ? { persistencePrincipal } : {}) });
      } catch (error) {
        if (error?.code === 'EXECUTION_NOT_FOUND') {
          throw new AppError('Task not found', 404, 'EXECUTION_NOT_FOUND');
        }
        throw error;
      }
      let startIndex = 0;
      if (after !== null) {
        const cursorIndex = events.findIndex(event => String(event.id) === after);
        if (cursorIndex < 0) {
          throw new AppError('Task event cursor is no longer available', 409, 'EVENT_CURSOR_NOT_FOUND');
        }
        startIndex = cursorIndex + 1;
      }

      const page = events.slice(startIndex, startIndex + limit).map(event => {
        const data = event?.data && typeof event.data === 'object' && !Array.isArray(event.data)
          ? event.data
          : {};
        const safeString = (value, max = 100) =>
          typeof value === 'string' ? value.replace(/[\r\n\0]/g, '').slice(0, max) : null;
        const sequence = event?.sequence == null ? null : Number(event.sequence);
        return {
          id: safeString(String(event?.id || ''), 200),
          taskId: executionId,
          sequence: Number.isFinite(sequence) ? sequence : null,
          timestamp: safeString(event?.timestamp, 40),
          type: safeString(event?.type, 100) || 'unknown',
          stepId: safeString(data.stepId || (typeof data.step === 'string' ? data.step : ''), 100),
          outcome: safeString(data.status, 80),
          details: Object.fromEntries(
            ['step', 'stepId', 'tool', 'status', 'errorCode']
              .map(key => [key, data[key]])
              .filter(([, value]) => typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value)))
              .map(([key, value]) => [key, typeof value === 'string' ? value.replace(/[\r\n\0]/g, '').slice(0, 100) : value])
          )
        };
      });

      const hasMore = startIndex + page.length < events.length;
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
        'X-ORIENT-API-Version': 'v1'
      });
      res.end(JSON.stringify({
        apiVersion: 'v1',
        items: page,
        page: {
          limit,
          nextCursor: page.length ? page[page.length - 1].id : after,
          hasMore,
          gapDetected: false
        }
      }));
    },
  };
}

module.exports = createAgentTaskReadRoutes;
