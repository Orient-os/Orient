const AppError = require('../../../core/errors/AppError');
const { ownerProjectOutcome } = require('../../../core/runtime/project-outcome-projection');

function createAgentExecutionControlRoutes(agentService, { sendHold, sendProjectFailure }) {
  return {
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

module.exports = createAgentExecutionControlRoutes;
