const { resolvePersistenceRequestScope } = require('../../../core/security/persistence-principal');
const logger = require('../../../core/logging/logger');
const { projectReviewFields } = require('../../../core/runtime/project-outcome-projection');

function createAgentTaskStreamRoutes(agentService, { onFinalAnswer, review }) {
  const ownerChatStreamConnections = new Map();
  let ownerChatStreamConnectionCount = 0;

  return {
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
  };
}

module.exports = createAgentTaskStreamRoutes;
