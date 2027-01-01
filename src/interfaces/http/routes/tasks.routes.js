const { readBody } = require('../request-context');

async function createTask(ctx, req, res, requestUrl) {
  const { agentRoutes, ownerSession, ownerPersistencePrincipal } = ctx;
  const rawBody = await readBody(req, 8192);
  await agentRoutes.createTask(req, res, rawBody, {
    sessionId: ownerSession.sessionId
  }, ownerPersistencePrincipal);
  return;
}

async function listTasks(ctx, req, res, requestUrl) {
  const { agentRoutes, taskReadPrincipal } = ctx;
  await agentRoutes.tasks(req, res, taskReadPrincipal);
  return;
}

async function taskEvents(ctx, req, res, requestUrl) {
  const { agentRoutes, taskReadPrincipal, v1TaskEventsMatch } = ctx;
  await agentRoutes.taskEvents(req, res, v1TaskEventsMatch, taskReadPrincipal);
  return;
}

async function task(ctx, req, res, requestUrl) {
  const { agentRoutes, taskReadPrincipal, v1TaskMatch } = ctx;
  await agentRoutes.task(req, res, v1TaskMatch[1], taskReadPrincipal);
  return;
}

module.exports = { createTask, listTasks, taskEvents, task };
