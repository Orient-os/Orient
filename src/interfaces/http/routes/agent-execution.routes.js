const AppError = require('../../../core/errors/AppError');
const { ownerProjectOutcome } = require('../../../core/runtime/project-outcome-projection');

function createAgentExecutionRoutes(agentService) {
  return {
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
  };
}

module.exports = createAgentExecutionRoutes;
