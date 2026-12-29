const { resolvePersistenceRequestScope } = require('../../../core/security/persistence-principal');
const AppError = require('../../../core/errors/AppError');
const logger = require('../../../core/logging/logger');
const { ownerProjectOutcome, projectOutcomeFields, projectReviewFields } = require('../../../core/runtime/project-outcome-projection');
const { createRuntimeResponseV1, MAX_ASSISTANT_TEXT_CHARS } = require('../contracts/runtime-response.v1');

function createAgentRoutes(agentService, { onFinalAnswer = null, onTaskCreated = null } = {}) {
  const read = agentService?.projectReviewReader;
  const review = read ? require('./project-review-v2.routes')({ ...agentService.projectReviewActions, read }) : null;
  function sendHold(req, res, error, id, principal) {
    if (!require('../../../core/execution/project-confirmation').isReviewHold(error)) return false;
    if (!review) throw require('../../../core/execution/project-confirmation').uncertain();
    return review.resume(req, res, id, principal);
  }
  const ownerChatStreamConnections = new Map();
  let ownerChatStreamConnectionCount = 0;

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

  return {
    ...(review ? { review } : {}),
    async createTask(req, res, body, ownerSessionContext = null, persistencePrincipal = null) {
      let payload;
      try {
        payload = typeof body === 'string' ? JSON.parse(body || '{}') : body;
      } catch (_) {
        throw new AppError('Invalid JSON body', 400, 'INVALID_JSON');
      }
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw new AppError('Task request must be a JSON object', 400, 'VALIDATION_ERROR');
      }

      const idempotencyKey = req.headers?.['idempotency-key'] || payload.idempotencyKey;
      let result;
      try {
        result = await agentService.createTask({
          goal: payload.goal,
          idempotencyKey,
          ownerSessionContext,
          persistencePrincipal
        });
      } catch (error) {
        if (await sendProjectFailure(res, error, error.executionId, persistencePrincipal)) return;
        throw error;
      }
      if (typeof onTaskCreated === 'function' && typeof result.task?.id === 'string' &&
          typeof req?.ownerChatMessageId === 'string') {
        await onTaskCreated({
          executionId: result.task.id,
          messageId: req.ownerChatMessageId,
          idempotencyKey: typeof idempotencyKey === 'string' ? idempotencyKey : null,
          replayed: Boolean(result.replayed),
          ...(persistencePrincipal ? { persistencePrincipal } : {})
        });
      }
      const statusCode = result.replayed ? 200 : 201;
      res.writeHead(statusCode, {
        'Content-Type': 'application/json; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
        'X-ORIENT-API-Version': 'v1',
        'Location': '/api/v1/tasks/' + encodeURIComponent(result.task.id)
      });
      res.end(JSON.stringify({
        apiVersion: 'v1',
        task: result.task,
        replayed: result.replayed
      }));
    },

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

    async taskStream(req, res, executionId, persistencePrincipal = null) {
      let closed = false;
      let slotAcquired = false;
      let slotReleased = false;
      let unsubscribe = null;
      let pollTimer = null;
      let heartbeatTimer = null;
      let maxAgeTimer = null;
      let resolveFinished;
      let pollInProgress = false;
      let finalAnswerCallbackCalled = false;
      const finished = new Promise(resolve => { resolveFinished = resolve; });
      const abortController = new AbortController();
      const { tenantId, userId } = resolvePersistenceRequestScope({
        tenantId: agentService.runtime?.tenantId,
        persistencePrincipal
      });
      const ownerKey = JSON.stringify([tenantId, userId]);

      const releaseSlot = () => {
        if (!slotAcquired || slotReleased) return;
        slotReleased = true;
        const current = ownerChatStreamConnections.get(ownerKey) || 0;
        if (current <= 1) ownerChatStreamConnections.delete(ownerKey);
        else ownerChatStreamConnections.set(ownerKey, current - 1);
        ownerChatStreamConnectionCount = Math.max(0, ownerChatStreamConnectionCount - 1);
      };

      const unsubscribeProgress = () => {
        if (typeof unsubscribe !== 'function') return;
        try { unsubscribe(); } catch {}
        unsubscribe = null;
      };
      const cleanup = () => {
        if (closed) return;
        closed = true;
        if (pollTimer) clearInterval(pollTimer);
        if (heartbeatTimer) clearInterval(heartbeatTimer);
        if (maxAgeTimer) clearTimeout(maxAgeTimer);
        unsubscribeProgress();
        abortController.abort();
        releaseSlot();
        resolveFinished();
      };

      const writable = () => !closed && !res.destroyed && !res.writableEnded;
      const sendJson = (statusCode, code) => {
        if (res.headersSent || res.destroyed || res.writableEnded) return;
        res.writeHead(statusCode, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff'
        });
        res.end(JSON.stringify({ ok: false, code }));
      };
      const safeErrorCode = error => {
        const code = typeof error?.code === 'string' ? error.code : 'OWNER_CHAT_STREAM_FAILED';
        return /^[A-Z0-9_.-]{1,100}$/.test(code) ? code : 'OWNER_CHAT_STREAM_FAILED';
      };
      const logStreamError = error => {
        logger.error('Owner chat SSE stream failed', { code: safeErrorCode(error) });
      };
      const writeEvent = (event, payload) => {
        if (!writable()) return false;
        try {
          res.write('event: ' + event + '\ndata: ' + JSON.stringify(payload) + '\n\n');
          return true;
        } catch {
          cleanup();
          return false;
        }
      };
      const finishStream = () => {
        if (!res.destroyed && !res.writableEnded) res.end();
        cleanup();
      };
      const sendStreamError = error => {
        logStreamError(error);
        if (writable()) {
          writeEvent('error', { code: safeErrorCode(error) });
          finishStream();
        } else {
          cleanup();
        }
      };

      req.on('aborted', cleanup);
      res.on('close', cleanup);

      try {
        let initialStatus;
        try {
          initialStatus = await agentService.getExecutionStatus(executionId, { persistencePrincipal });
        } catch (error) {
          const notFound = error?.statusCode === 404 ||
            error?.code === 'EXECUTION_NOT_FOUND' ||
            error?.code === 'OWNER_SCOPE_MISMATCH';
          sendJson(notFound ? 404 : 503, notFound ? 'EXECUTION_NOT_FOUND' : 'OWNER_CHAT_STREAM_UNAVAILABLE');
          return;
        }
        if (closed) return;
        if (!initialStatus || typeof initialStatus.status !== 'string' ||
            (initialStatus.executionId && initialStatus.executionId !== executionId)) {
          sendJson(404, 'EXECUTION_NOT_FOUND');
          return;
        }

        if (review && initialStatus.status === 'needs_review') {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff', 'X-ORIENT-API-Version': 'v2'
          });
          writeEvent('status', { status: initialStatus.status,
            ...projectReviewFields(initialStatus.review, initialStatus.status, persistencePrincipal, true) });
          finishStream();
          return;
        }

        const ownerCount = ownerChatStreamConnections.get(ownerKey) || 0;
        if (ownerCount >= 5 || ownerChatStreamConnectionCount >= 50) {
          sendJson(429, 'OWNER_CHAT_STREAM_LIMIT_REACHED');
          return;
        }
        ownerChatStreamConnections.set(ownerKey, ownerCount + 1);
        ownerChatStreamConnectionCount += 1;
        slotAcquired = true;

        const queuedProgress = [];
        const onProgress = item => {
          if (!item || item.type !== 'progress' || typeof item.text !== 'string') return;
          const payload = {
            phase: typeof item.phase === 'string' ? item.phase.slice(0, 40) : 'running',
            step: Number.isSafeInteger(item.step) && item.step >= 1 ? item.step : null,
            text: item.text.replace(/[\r\n\0]/g, '').slice(0, 300)
          };
          if (!payload.text) return;
          if (!res.headersSent) queuedProgress.push(payload);
          else writeEvent('progress', payload);
        };

        try {
          unsubscribe = await agentService.subscribeProgress(executionId, {
            persistencePrincipal,
            onProgress
          });
        } catch (error) {
          releaseSlot();
          const notFound = error?.statusCode === 404 ||
            error?.code === 'EXECUTION_NOT_FOUND' ||
            error?.code === 'OWNER_SCOPE_MISMATCH';
          sendJson(notFound ? 404 : 503, notFound ? 'EXECUTION_NOT_FOUND' : 'OWNER_CHAT_STREAM_UNAVAILABLE');
          return;
        }
        if (closed) {
          unsubscribeProgress();
          return;
        }
        if (typeof unsubscribe !== 'function') unsubscribe = () => {};

        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          'Connection': 'keep-alive',
          'X-Accel-Buffering': 'no',
          'X-Content-Type-Options': 'nosniff'
        });
        res.flushHeaders?.();
        res.socket?.setNoDelay(true);
        res.write('retry: 3000\n\n');
        for (const progress of queuedProgress) writeEvent('progress', progress);
        if (closed) return;

        const runtime = agentService.runtime || {};
        const heartbeatMs = Number.isSafeInteger(runtime.ownerChatSseHeartbeatMs) &&
          runtime.ownerChatSseHeartbeatMs > 0 ? runtime.ownerChatSseHeartbeatMs : 15000;
        const maxAgeMs = Number.isSafeInteger(runtime.ownerChatSseMaxAgeMs) &&
          runtime.ownerChatSseMaxAgeMs > 0 ? runtime.ownerChatSseMaxAgeMs : 5 * 60 * 1000;

        heartbeatTimer = setInterval(() => {
          if (!writable()) return;
          try { res.write(': keep-alive\n\n'); } catch { cleanup(); }
        }, heartbeatMs);

        maxAgeTimer = setTimeout(() => {
          if (!writable()) return;
          writeEvent('timeout', {});
          finishStream();
        }, maxAgeMs);

        const streamFinalAnswer = async () => {
          try {
            const iterable = agentService.streamFinalAnswer(executionId, {
              persistencePrincipal,
              signal: abortController.signal
            });
            for await (const frame of iterable) {
              if (!writable()) return;
              if (frame?.type === 'delta' && typeof frame.text === 'string') {
                writeEvent('delta', { text: frame.text });
                continue;
              }
              if (frame?.type === 'final' && typeof frame.text === 'string') {
                writeEvent('final', { text: frame.text });
                if (!finalAnswerCallbackCalled && typeof onFinalAnswer === 'function') {
                  finalAnswerCallbackCalled = true;
                  try {
                    await onFinalAnswer({
                      executionId,
                      text: frame.text,
                      ...(persistencePrincipal ? { persistencePrincipal } : {})
                    });
                  } catch (error) {
                    logger.error('Owner chat final answer persistence failed', {
                      code: safeErrorCode(error) || 'OWNER_CHAT_ANSWER_WRITE_FAILED'
                    });
                  }
                }
                finishStream();
                return;
              }
              if (frame?.type === 'pending' || frame?.type === 'unavailable') {
                writeEvent(frame.type, {});
                finishStream();
                return;
              }
            }
            if (writable()) {
              writeEvent('pending', {});
              finishStream();
            }
          } catch (error) {
            sendStreamError(error);
          }
        };

        const handleStatus = async status => {
          if (!status || typeof status.status !== 'string') {
            writeEvent('status', { status: 'failed' });
            finishStream();
            return;
          }
          if (review && status.status === 'needs_review') {
            writeEvent('status', { status: status.status,
              ...projectReviewFields(status.review, status.status, persistencePrincipal, true) });
            finishStream();
            return;
          }
          if (status.status === 'completed') {
            if (pollTimer) {
              clearInterval(pollTimer);
              pollTimer = null;
            }
            await streamFinalAnswer();
            return;
          }
          if (status.status === 'failed' || status.status === 'cancelled') {
            writeEvent('status', { status: status.status });
            finishStream();
          }
        };

        const poll = async () => {
          if (closed || pollInProgress) return;
          pollInProgress = true;
          try {
            const status = await agentService.getExecutionStatus(executionId, { persistencePrincipal });
            if (!closed) await handleStatus(status);
          } catch (error) {
            if (!closed) sendStreamError(error);
          } finally {
            pollInProgress = false;
          }
        };

        if (initialStatus.status === 'needs_review' || initialStatus.status === 'completed' ||
            initialStatus.status === 'failed' ||
            initialStatus.status === 'cancelled') {
          await handleStatus(initialStatus);
        } else {
          pollTimer = setInterval(() => { void poll(); }, 1000);
        }
        await finished;
      } catch (error) {
        if (res.headersSent) {
          sendStreamError(error);
        } else {
          const notFound = error?.statusCode === 404 ||
            error?.code === 'EXECUTION_NOT_FOUND' ||
            error?.code === 'OWNER_SCOPE_MISMATCH';
          sendJson(notFound ? 404 : 503, notFound ? 'EXECUTION_NOT_FOUND' : 'OWNER_CHAT_STREAM_UNAVAILABLE');
        }
      } finally {
        cleanup();
      }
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

    async executions(req, res, persistencePrincipal = null) {
      const url = new URL(req.url, 'http://localhost');
      const limitValue = url.searchParams.get('limit');
      const offsetValue = url.searchParams.get('offset');
      const limit = limitValue === null ? 50 : Number(limitValue);
      const offset = offsetValue === null ? 0 : Number(offsetValue);
      if (!Number.isInteger(limit) || !Number.isInteger(offset) || limit < 1 || offset < 0) {
        throw new AppError('Invalid execution history pagination', 400, 'INVALID_PAGINATION');
      }
      const result = await agentService.listExecutionSummaries({ limit, offset, ...(persistencePrincipal ? { persistencePrincipal } : {}) });
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store'
      });
      res.end(JSON.stringify(result, null, 2));
    },

    async getApprovalDecision(req, res, approvalId, executionId, persistencePrincipal) {
      if (!executionId || executionId.length > 200) {
        throw new AppError('Approval lookup requires a valid executionId', 400, 'INVALID_APPROVAL_EXECUTION');
      }
      const approval = await agentService.getDecisionForExecution({ approvalId, executionId, persistencePrincipal });
      if (!approval) throw new AppError('Approval not found', 404, 'APPROVAL_NOT_FOUND');
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store'
      });
      res.end(JSON.stringify({ decision: approval.decision?.status ?? null }));
    },

    async decideApproval(req, res, approvalId, body, actorId, persistencePrincipal = null) {
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new AppError('Invalid approval decision body', 400, 'INVALID_JSON');
      }
      const executionId = typeof body.executionId === 'string' ? body.executionId.trim() : '';
      const decision = body.decision;
      if (!executionId || executionId.length > 200 || !['approved', 'rejected'].includes(decision)) {
        throw new AppError('Approval decision requires executionId and an approved/rejected decision', 400, 'INVALID_APPROVAL_DECISION');
      }
      if (typeof actorId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(actorId)) {
        throw new AppError('Owner authorization is required', 403, 'APPROVAL_DECISION_FORBIDDEN');
      }
      let result;
      try {
        result = await agentService.decideApproval({ approvalId, executionId, decision, actorId, ...(persistencePrincipal ? { persistencePrincipal } : {}) });
      } catch (error) {
        const decisionErrors = {
          APPROVAL_NOT_FOUND: [404, 'Approval not found'],
          // Avoid leaking whether an approval exists in another tenant.
          APPROVAL_TENANT_MISMATCH: [404, 'Approval not found'],
          APPROVAL_EXECUTION_MISMATCH: [409, 'Approval execution does not match'],
          APPROVAL_DECISION_CONFLICT: [409, 'Approval already has a different decision'],
          APPROVAL_ALREADY_USED: [409, 'Approval has already been consumed'],
          APPROVAL_EXPIRED: [410, 'Approval has expired'],
          APPROVAL_DECISION_FORBIDDEN: [403, 'Approval decision is not authorized'],
          APPROVAL_ID_REQUIRED: [400, 'approvalId is required'],
          APPROVAL_DECISION_INVALID: [400, 'Decision must be approved or rejected'],
          APPROVAL_ACTOR_REQUIRED: [400, 'Decision actor is required'],
          APPROVAL_DECISION_PERSISTENCE_UNSUPPORTED: [503, 'Durable approval decisions are unavailable'],
          APPROVAL_SERVICE_REQUIRED: [503, 'Approval decisions are unavailable']
        };
        const mapped = decisionErrors[error?.code];
        if (!mapped) throw error;
        if (error.code === 'APPROVAL_DECISION_CONFLICT') {
          res.writeHead(mapped[0], {
            'Content-Type': 'application/json; charset=utf-8',
            'X-Content-Type-Options': 'nosniff',
            'Cache-Control': 'no-store'
          });
          res.end(JSON.stringify({ ok: false, code: error.code, message: mapped[1] }));
          return;
        }
        throw new AppError(mapped[1], mapped[0], error.code);
      }
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store'
      });
      res.end(JSON.stringify({ ok: true, ...result }));
    },

    async pendingApprovals(req, res, persistencePrincipal = null) {
      const url = new URL(req.url, 'http://localhost');
      const limitValue = url.searchParams.get('limit');
      const limit = limitValue === null ? 100 : Number(limitValue);
      if (!Number.isInteger(limit) || limit < 1) {
        throw new AppError('Invalid approval inbox limit', 400, 'INVALID_PAGINATION');
      }
      const result = await agentService.listPendingApprovals({ limit, ...(persistencePrincipal ? { persistencePrincipal } : {}) });
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store'
      });
      res.end(JSON.stringify(result, null, 2));
    },

    async events(req, res, executionId, persistencePrincipal = null) {
      const initialEvents = await agentService.getExecutionEvents(executionId, { limit: 200, ...(persistencePrincipal ? { persistencePrincipal } : {}) });
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        'Connection': 'keep-alive',
        'X-Content-Type-Options': 'nosniff',
        'X-Accel-Buffering': 'no'
      });
      res.flushHeaders?.();
      res.write('retry: 3000\n: ORIENT execution event stream\n\n');

      let lastEventId = String(req.headers?.['last-event-id'] || '').replace(/[\r\n\0]/g, '').slice(0, 200) || null;
      let initialized = false;
      let closed = false;
      let polling = false;
      let lastHeartbeatAt = Date.now();

      const safeEvent = (event) => {
        const rawData = event?.data && typeof event.data === 'object' ? event.data : {};
        const pick = (key, max = 80) => {
          const value = rawData[key];
          if (typeof value === 'string') return value.replace(/[\r\n\0]/g, '').slice(0, max);
          if (typeof value === 'number' && Number.isFinite(value)) return value;
          return undefined;
        };
        return {
          id: String(event?.id || '').replace(/[\r\n\0]/g, '').slice(0, 200),
          type: String(event?.type || 'unknown').replace(/[^a-zA-Z0-9._-]/g, '').slice(0, 100) || 'unknown',
          executionId: String(event?.executionId || executionId).slice(0, 200),
          goalId: event?.goalId ? String(event.goalId).slice(0, 200) : null,
          timestamp: typeof event?.timestamp === 'string' ? event.timestamp.slice(0, 40) : null,
          sequence: event?.sequence != null && Number.isFinite(Number(event.sequence)) ? Number(event.sequence) : null,
          details: Object.fromEntries(['step', 'stepId', 'tool', 'status', 'errorCode'].map(key => [key, pick(key)]).filter(([, value]) => value !== undefined))
        };
      };

      const writeEvent = (event) => {
        const safe = safeEvent(event);
        if (!safe.id) return;
        res.write(`id: ${safe.id}\nevent: execution\ndata: ${JSON.stringify(safe)}\n\n`);
        lastEventId = safe.id;
      };

      const poll = async (providedEvents = null) => {
        if (closed || polling) return;
        polling = true;
        try {
          const events = providedEvents || await agentService.getExecutionEvents(executionId, { limit: 200, persistencePrincipal });
          if (closed) return;
          let startIndex = 0;
          if (!initialized) {
            if (lastEventId) {
              const cursor = events.findIndex(event => String(event.id) === lastEventId);
              if (cursor >= 0) startIndex = cursor + 1;
              else {
                res.write(`event: reset\ndata: ${JSON.stringify({ reason: 'cursor_not_found', replayingLatest: Math.min(50, events.length) })}\n\n`);
                startIndex = Math.max(0, events.length - 50);
              }
            } else {
              startIndex = Math.max(0, events.length - 50);
            }
            initialized = true;
          } else if (lastEventId) {
            const cursor = events.findIndex(event => String(event.id) === lastEventId);
            if (cursor >= 0) startIndex = cursor + 1;
            else if (events.length && String(events[events.length - 1].id) !== lastEventId) {
              res.write(`event: reset\ndata: ${JSON.stringify({ reason: 'cursor_not_found', replayingLatest: Math.min(50, events.length) })}\n\n`);
              startIndex = Math.max(0, events.length - 50);
            } else startIndex = events.length;
          }
          for (const event of events.slice(startIndex)) {
            if (closed) return;
            writeEvent(event);
          }
          if (Date.now() - lastHeartbeatAt >= 15000) {
            res.write(': keep-alive\n\n');
            lastHeartbeatAt = Date.now();
          }
        } catch {
          if (!closed) {
            res.write(`event: stream-error\ndata: ${JSON.stringify({ error: 'Execution event stream temporarily unavailable' })}\n\n`);
            cleanup();
            res.end();
          }
        } finally {
          polling = false;
        }
      };

      const cleanup = () => {
        if (closed) return;
        closed = true;
        clearInterval(pollTimer);
        clearInterval(heartbeatTimer);
      };
      const pollTimer = setInterval(() => { void poll(); }, 1000);
      const heartbeatTimer = setInterval(() => {
        if (!closed && Date.now() - lastHeartbeatAt >= 15000) {
          res.write(': keep-alive\n\n');
          lastHeartbeatAt = Date.now();
        }
      }, 5000);
      req.on('aborted', cleanup);
      res.on('close', cleanup);
      void poll(initialEvents);
    },

    async status(req, res, executionId, persistencePrincipal = null) {
      const result = await agentService.getExecutionStatus(executionId, { persistencePrincipal });

      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store'
      });

      const projectOutcome = ownerProjectOutcome(result.projectOutcome, result.status, persistencePrincipal);
      if (projectOutcome && result.status === 'failed') {
        res.end(JSON.stringify({ executionId: result.executionId, status: 'failed', projectOutcome }));
      } else {
        res.end(JSON.stringify(result, null, 2));
      }
    },

    async approvals(req, res, executionId, persistencePrincipal = null) {
      const result =
        await agentService.getExecutionApprovals(executionId, persistencePrincipal ? { persistencePrincipal } : {});

      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store'
      });

      res.end(JSON.stringify(result, null, 2));
    },

    async resume(req, res, executionId, body, ownerSessionContext = null, persistencePrincipal = null) {
      let options = {};

      if (body) {
        try {
          options =
            typeof body === 'string'
              ? JSON.parse(body)
              : body;
        } catch {
          throw new AppError(
            'Invalid JSON body',
            400,
            'INVALID_JSON'
          );
        }
      }

      if (ownerSessionContext !== null) {
        await agentService.assertOwnerSessionContext(ownerSessionContext);
      }
      let result;
      try {
        result = await agentService.resumeExecution(executionId, options || {}, ownerSessionContext, persistencePrincipal);
      } catch (error) {
        const held = sendHold(req, res, error, executionId, persistencePrincipal);
        if (held) return held;
        if (await sendProjectFailure(res, error, executionId, persistencePrincipal)) return;
        throw error;
      }
      const replayOutcome = ownerProjectOutcome(result?.execution?.metadata?.projectOutcome, result?.execution?.status, persistencePrincipal);
      if (result?.resumed === false && result.reason === 'execution_already_terminal' && replayOutcome && result.execution.executionId === executionId &&
          result.execution.status === 'failed') {
        result = { resumed: false, reason: result.reason, ...(typeof result.reconciled === 'boolean' ? { reconciled: result.reconciled } : {}),
          execution: { executionId, status: 'failed', projectOutcome: replayOutcome } };
      }

      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store'
      });

      res.end(JSON.stringify(result, null, 2));
    },

    async cancel(req, res, executionId, body, persistencePrincipal = null) {
      let options = {};
      if (body) {
        try {
          options = typeof body === 'string' ? JSON.parse(body) : body;
        } catch {
          throw new AppError('Invalid JSON body', 400, 'INVALID_JSON');
        }
      }

      let result;
      try {
        result = await agentService.cancelExecution(executionId, { ...(options || {}), ...(persistencePrincipal ? { persistencePrincipal } : {}) });
      } catch (error) {
        const held = sendHold(req, res, error, executionId, persistencePrincipal);
        if (held) return held;
        throw error;
      }
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store'
      });
      res.end(JSON.stringify(result, null, 2));
    },

    async execute(req, res, body, ownerSessionContext = null, persistencePrincipal = null) {
      let input = '';

      const contentType =
        String(req.headers['content-type'] || '')
          .toLowerCase();

      if (
        contentType.includes('application/json')
      ) {
        try {
          const parsed =
            typeof body === 'string'
              ? JSON.parse(body)
              : body;

          input =
            typeof parsed?.input === 'string'
              ? parsed.input
              : '';
        } catch {
          input = '';
        }
      } else {
        input =
          new URLSearchParams(body).get('input') || '';
      }

      let result;
      try {
        result = await agentService.execute(input, { ownerSessionContext, persistencePrincipal });
      } catch (error) {
        if (await sendProjectFailure(res, error, error.executionId, persistencePrincipal)) return;
        throw error;
      }

      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'X-Content-Type-Options': 'nosniff'
      });

      res.end(
        JSON.stringify(result, null, 2)
      );
    }
  };
}

module.exports = createAgentRoutes;
