const { readBody } = require('../request-context');

function dashboard(ctx, req, res, requestUrl) {
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'",
    'Referrer-Policy': 'no-referrer'
  });
  res.end(require('fs').readFileSync(require('path').join(ctx.httpDirectory, 'dashboard.html'), 'utf8'));
  return;
}

function memoryHome(ctx, req, res, requestUrl) {
  const { ownerSession, memoryRoutes } = ctx;
  memoryRoutes.home(req, res, requestUrl, { csrfToken: ownerSession?.csrfToken });
  return;
}

async function memoryAdd(ctx, req, res, requestUrl) {
  const { memoryRoutes, memoryMutationBody } = ctx;
  const body = memoryMutationBody ?? await readBody(req);
  memoryRoutes.add(req, res, body);
  return;
}

async function memoryDelete(ctx, req, res, requestUrl) {
  const { memoryRoutes, memoryMutationBody } = ctx;
  const body = memoryMutationBody ?? await readBody(req);
  memoryRoutes.delete(req, res, body);
  return;
}

async function events(ctx, req, res, requestUrl) {
  const { agentRoutes, ownerPersistencePrincipal, executionEventsMatch } = ctx;
  await agentRoutes.events(
    req,
    res,
    decodeURIComponent(executionEventsMatch[1]),
    ownerPersistencePrincipal
  );
  return;
}

async function executions(ctx, req, res, requestUrl) {
  const { agentRoutes, ownerPersistencePrincipal } = ctx;
  await agentRoutes.executions(req, res, ownerPersistencePrincipal);
  return;
}

async function pendingApprovals(ctx, req, res, requestUrl) {
  const { agentRoutes, ownerPersistencePrincipal } = ctx;
  await agentRoutes.pendingApprovals(req, res, ownerPersistencePrincipal);
  return;
}

async function status(ctx, req, res, requestUrl) {
  const { agentRoutes, ownerPersistencePrincipal, executionStatusMatch } = ctx;
  await agentRoutes.status(
    req,
    res,
    decodeURIComponent(executionStatusMatch[1]),
    ownerPersistencePrincipal
  );
  return;
}

async function approvals(ctx, req, res, requestUrl) {
  const { agentRoutes, ownerPersistencePrincipal, executionApprovalsMatch } = ctx;
  await agentRoutes.approvals(
    req,
    res,
    decodeURIComponent(executionApprovalsMatch[1]),
    ownerPersistencePrincipal
  );
  return;
}

async function cancel(ctx, req, res, requestUrl) {
  const { agentRoutes, ownerPersistencePrincipal, executionCancelMatch } = ctx;
  const body = await readBody(req);
  await agentRoutes.cancel(
    req,
    res,
    decodeURIComponent(executionCancelMatch[1]),
    body,
    ownerPersistencePrincipal
  );
  return;
}

async function resume(ctx, req, res, requestUrl) {
  const { agentRoutes, ownerSession, ownerPersistencePrincipal, executionResumeMatch } = ctx;
  const body = await readBody(req);
  await agentRoutes.resume(
    req,
    res,
    decodeURIComponent(executionResumeMatch[1]),
    body,
    ownerSession ? { sessionId: ownerSession.sessionId } : null,
    ownerPersistencePrincipal
  );
  return;
}

async function execute(ctx, req, res, requestUrl) {
  const { agentRoutes, ownerSession, ownerPersistencePrincipal } = ctx;
  const body = await readBody(req);
  await agentRoutes.execute(
    req,
    res,
    body,
    ownerSession ? { sessionId: ownerSession.sessionId } : null,
    ownerPersistencePrincipal
  );
  return;
}

module.exports = { dashboard, memoryHome, memoryAdd, memoryDelete, events, executions, pendingApprovals, status, approvals, cancel, resume, execute };
