const { readBody, sendJson } = require('../request-context');

async function pairingPage(ctx, req, res, requestUrl) {
  const { validateLocalRuntimeRequest, rejectBrowserPolicy } = ctx;
  const localPolicy = validateLocalRuntimeRequest(req);
  if (!localPolicy.ok) {
    await rejectBrowserPolicy(localPolicy.code);
    return;
  }
  if (req.method !== 'GET') {
    sendJson(res, 405, { ok: false, code: 'BROWSER_LOCAL_METHOD_REJECTED' });
    return;
  }
  if (requestUrl.pathname === '/runtime/pairing') {
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"
    });
    res.end(require('node:fs').readFileSync(require('node:path').join(ctx.httpDirectory, 'browser-runtime-pairing.html'), 'utf8'));
    return;
  }
  res.writeHead(200, {
    'Content-Type': 'application/javascript; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'; script-src 'self'; base-uri 'none'"
  });
  res.end(require('node:fs').readFileSync(require('node:path').join(ctx.httpDirectory, 'browser-runtime-pairing.js'), 'utf8'));
  return;
}

async function localApi(ctx, req, res, requestUrl) {
  const { validateLocalRuntimeRequest, rejectBrowserPolicy, browserRuntimeGateway, ownerAuth, ownerCookie, userSessionResolver, timingSafeEqual, createPersistencePrincipal, tenantId, ownerId, recordBrowserAction } = ctx;
  const isContext = requestUrl.pathname === '/browser-runtime/local/context' && req.method === 'GET';
  const localPolicy = validateLocalRuntimeRequest(req, { requireOrigin: !isContext });
  if (!localPolicy.ok) {
    await rejectBrowserPolicy(localPolicy.code);
    return;
  }
  if (!browserRuntimeGateway) {
    sendJson(res, 503, { ok: false, code: 'BROWSER_GATEWAY_UNAVAILABLE' });
    return;
  }
  if (req.method !== 'POST' && !isContext) {
    sendJson(res, 405, { ok: false, code: 'BROWSER_LOCAL_METHOD_REJECTED' });
    return;
  }
  // Read the bounded request before authenticating so password rotation
  // can invalidate a cookie while its request body is still arriving.
  const rawBody = isContext ? null : await readBody(req, 4096);
  const localOwner = ownerAuth?.enabled ? ownerAuth.authenticate(ownerCookie) : null;
  const localUser = !localOwner && typeof userSessionResolver === 'function' ? userSessionResolver(req) : null;
  const localSession = localOwner || localUser;
  if (!localSession) {
    ctx.authenticationOutcome = 'unauthenticated';
    sendJson(res, 401, { ok: false, code: 'BROWSER_LOCAL_AUTH_REQUIRED' });
    return;
  }
  ctx.authenticationOutcome = 'authenticated';
  if (localOwner && ownerAuth.status?.().passwordChangeRequired) {
    sendJson(res, 403, { ok: false, code: 'OWNER_PASSWORD_CHANGE_REQUIRED' });
    return;
  }
  if (isContext) {
    sendJson(res, 200, { ok: true, role: localOwner ? 'owner' : 'user', csrfToken: localSession.csrfToken });
    return;
  }
  const csrf = req.headers['x-orient-csrf'];
  const userCsrf = localUser?.csrfToken;
  const verifiedCsrf = localOwner ? ownerAuth.verifyCsrf(localOwner, csrf) :
    /^[A-Za-z0-9_-]{43}$/.test(userCsrf || '') && /^[A-Za-z0-9_-]{43}$/.test(csrf || '') &&
    timingSafeEqual(Buffer.from(userCsrf), Buffer.from(csrf));
  if (!verifiedCsrf) {
    ctx.authenticationOutcome = 'csrf_rejected';
    sendJson(res, 403, { ok: false, code: 'BROWSER_LOCAL_CSRF_REJECTED' });
    return;
  }
  const principal = createPersistencePrincipal({
    tenantId, userId: localOwner ? ownerId : localUser.userId,
    role: localOwner ? 'owner' : 'user',
    sessionId: localSession.sessionId
  });
  let payload;
  try { payload = JSON.parse(rawBody || '{}'); }
  catch { sendJson(res, 400, { ok: false, code: 'INVALID_JSON' }); return; }
  if (requestUrl.pathname === '/browser-runtime/local/pending') {
    sendJson(res, 200, { ok: true, pairings: browserRuntimeGateway.listPendingPairings(principal) });
    return;
  }
  if (requestUrl.pathname === '/browser-runtime/local/sessions') {
    sendJson(res, 200, { ok: true, sessions: browserRuntimeGateway.listSessions(principal) });
    return;
  }
  if (requestUrl.pathname === '/browser-runtime/local/challenge') {
    try { sendJson(res, 200, { ok: true, ...browserRuntimeGateway.createChallenge(principal) }); }
    catch (error) {
      if (error.code !== 'BROWSER_PAIRING_CAPACITY') throw error;
      sendJson(res, 429, { ok: false, code: error.code });
    }
    return;
  }
  if (requestUrl.pathname === '/browser-runtime/local/approve') {
    try { sendJson(res, 200, { ok: true, ...browserRuntimeGateway.approvePairing(payload?.requestId, principal) }); }
    catch (error) { sendJson(res, 400, { ok: false, code: error.code || 'BROWSER_PAIRING_REJECTED' }); }
    return;
  }
  if (requestUrl.pathname === '/browser-runtime/local/decline') {
    try { sendJson(res, 200, { ok: true, ...browserRuntimeGateway.declinePairing(payload?.requestId, principal) }); }
    catch (error) { sendJson(res, 400, { ok: false, code: error.code || 'BROWSER_PAIRING_REJECTED' }); }
    return;
  }
  if (requestUrl.pathname === '/browser-runtime/local/revoke') {
    const revoked = browserRuntimeGateway.revokeSession(payload?.sessionId, principal);
    if (revoked) await recordBrowserAction('action.succeeded', 'browser-runtime.session-revoked');
    sendJson(res, 200, { ok: true, revoked });
    return;
  }
  sendJson(res, 404, { ok: false, code: 'BROWSER_LOCAL_ROUTE_NOT_FOUND' });
  return;
}

async function publicApi(ctx, req, res, requestUrl) {
  const { validateBrowserRuntimeRequest, rejectBrowserPolicy, browserRuntimeGateway, recordBrowserAction, browserRuntimePreflight, browserRuntimeVersion } = ctx;
  const browserPolicy = validateBrowserRuntimeRequest(req, {
    allowedOrigin: browserRuntimeGateway?.allowedOrigin,
    port: req.socket?.localPort
  });
  if (!browserPolicy.ok) {
    await rejectBrowserPolicy(browserPolicy.code);
    return;
  }
  const corsHeaders = { 'Access-Control-Allow-Origin': browserPolicy.origin, Vary: 'Origin' };
  if (req.method === 'OPTIONS') {
    const preflight = browserRuntimePreflight(req, requestUrl.pathname);
    if (!preflight) {
      sendJson(res, 403, { ok: false, code: 'BROWSER_PREFLIGHT_REJECTED' });
      return;
    }
    res.writeHead(204, { ...corsHeaders, ...preflight });
    res.end();
    return;
  }
  if (browserRuntimeGateway?.apiVersion == null) {
    sendJson(res, 503, { ok: false, code: 'BROWSER_GATEWAY_UNAVAILABLE' }, corsHeaders);
    return;
  }
  if (req.method === 'GET' && requestUrl.pathname === '/browser-runtime/version') {
    sendJson(res, 200, {
      ok: true,
      apiVersion: browserRuntimeGateway.apiVersion,
      runtimeVersion: browserRuntimeVersion
    }, corsHeaders);
    return;
  }
  if (req.method === 'POST' && requestUrl.pathname === '/browser-runtime/pair/request') {
    if (req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
      sendJson(res, 415, { ok: false, code: 'BROWSER_CONTENT_TYPE_REJECTED' }, corsHeaders);
      return;
    }
    const rawBody = await readBody(req, 4096);
    let payload;
    try { payload = JSON.parse(rawBody || '{}'); }
    catch { sendJson(res, 400, { ok: false, code: 'INVALID_JSON' }, corsHeaders); return; }
    try {
      const result = browserRuntimeGateway.requestPairing({
        code: payload?.code,
        origin: browserPolicy.origin,
        apiVersion: payload?.apiVersion
      });
      sendJson(res, 202, { ok: true, ...result }, corsHeaders);
    } catch (error) {
      const status = error.code === 'BROWSER_VERSION_INCOMPATIBLE' ? 426 :
        error.code === 'BROWSER_ORIGIN_REJECTED' ? 403 :
          error.code === 'BROWSER_PAIRING_RATE_LIMITED' ? 429 : 401;
      sendJson(res, status, { ok: false, code: error.code || 'BROWSER_PAIRING_REJECTED' }, corsHeaders);
    }
    return;
  }
  if (req.method === 'POST' && requestUrl.pathname === '/browser-runtime/pair/status') {
    if (req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
      sendJson(res, 415, { ok: false, code: 'BROWSER_CONTENT_TYPE_REJECTED' }, corsHeaders);
      return;
    }
    const rawBody = await readBody(req, 4096);
    let payload;
    try { payload = JSON.parse(rawBody || '{}'); }
    catch { sendJson(res, 400, { ok: false, code: 'INVALID_JSON' }, corsHeaders); return; }
    try {
      const result = browserRuntimeGateway.pollPairing({
        requestId: payload?.requestId,
        origin: browserPolicy.origin,
        apiVersion: payload?.apiVersion
      });
      if (result.status === 'paired') await recordBrowserAction('action.succeeded', 'browser-runtime.pairing');
      sendJson(res, 200, { ok: true, ...result }, corsHeaders);
    } catch (error) {
      const status = error.code === 'BROWSER_VERSION_INCOMPATIBLE' ? 426 :
        error.code === 'BROWSER_PAIRING_DECLINED' ? 403 : 410;
      sendJson(res, status, { ok: false, code: error.code || 'BROWSER_PAIRING_EXPIRED' }, corsHeaders);
    }
    return;
  }
  if (['GET', 'DELETE'].includes(req.method) && requestUrl.pathname === '/browser-runtime/session') {
    const version = req.headers['x-orient-api-version'];
    if (version !== String(browserRuntimeGateway.apiVersion)) {
      sendJson(res, 426, { ok: false, code: 'BROWSER_VERSION_INCOMPATIBLE' }, corsHeaders);
      return;
    }
    const token = req.headers.authorization?.match(/^Bearer ([a-f0-9-]{36}\.[A-Za-z0-9_-]{43})$/)?.[1];
    const session = browserRuntimeGateway.authenticate(token);
    if (!session || session.origin !== browserPolicy.origin) {
      sendJson(res, 401, { ok: false, code: 'BROWSER_SESSION_INVALID' }, corsHeaders);
      return;
    }
    if (req.method === 'DELETE') {
      const revoked = browserRuntimeGateway.revokeSession(session.sessionId, session.principal);
      if (revoked) await recordBrowserAction('action.succeeded', 'browser-runtime.session-revoked');
      sendJson(res, 200, { ok: true, revoked }, corsHeaders);
      return;
    }
    sendJson(res, 200, {
      ok: true,
      session: { role: session.principal.role, origin: session.origin, expiresAt: session.expiresAt },
      apiVersion: browserRuntimeGateway.apiVersion,
      runtimeVersion: browserRuntimeVersion
    }, corsHeaders);
    return;
  }
  sendJson(res, 404, { ok: false, code: 'BROWSER_ROUTE_NOT_FOUND' }, corsHeaders);
  return;
}

module.exports = { pairingPage, localApi, publicApi };
