const AppError = require('../../../core/errors/AppError');

function createAgentTaskCreateRoutes(agentService, { onTaskCreated, sendProjectFailure }) {
  return {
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
  };
}

module.exports = createAgentTaskCreateRoutes;
