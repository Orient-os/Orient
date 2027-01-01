const { readBody, parseCookies, sendJson } = require('../request-context');

function dashboardPage(ctx, req, res, requestUrl) {
  const { ownerAuth } = ctx;
  if (ownerAuth) {
    const pageOwnerCookie = parseCookies(req.headers.cookie).orient_owner_session;
    const pageOwnerSession = ownerAuth.enabled ? ownerAuth.authenticate(pageOwnerCookie) : null;
    if (!pageOwnerSession) {
      res.writeHead(302, { Location: '/auth?mode=owner', 'Cache-Control': 'no-store' });
      res.end();
      return;
    }
    if (typeof ownerAuth.status === 'function' && ownerAuth.status().passwordChangeRequired) {
      res.writeHead(302, { Location: '/owner.html', 'Cache-Control': 'no-store' });
      res.end();
      return;
    }
  }
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
    'Pragma': 'no-cache',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy': "default-src 'none'; img-src 'self'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"
  });
  res.end(require('fs').readFileSync(require('path').join(ctx.httpDirectory, 'owner-dashboard.html'), 'utf8'));
  return;
}

function dashboardScript(ctx, req, res, requestUrl) {
  res.writeHead(200, {
    'Content-Type': 'application/javascript; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'none'; script-src 'self'; base-uri 'none'"
  });
  res.end(require('fs').readFileSync(require('path').join(ctx.httpDirectory, 'owner-dashboard.js'), 'utf8'));
  return;
}

async function userChat(ctx, req, res, requestUrl) {
  const { ownerAuth, userSessionResolver, timingSafeEqual, userPersistencePrincipal, callerScopedTaskReads, isSameOrigin, userChatSessionTag, validTaskRead, taskAdmission, agentRoutes } = ctx;
  if (!callerScopedTaskReads || !ownerAuth?.enabled) {
    sendJson(res, 404, { code: 'USER_CHAT_UNAVAILABLE' });
    return;
  }
  const cookieNames = String(req.headers.cookie || '').split(';')
    .map(part => part.split('=', 1)[0].trim());
  if (!userPersistencePrincipal || cookieNames.filter(name => name === 'orient_user_session').length !== 1 ||
      cookieNames.includes('orient_owner_session')) {
    ctx.authenticationOutcome = 'unauthenticated';
    sendJson(res, 401, { code: 'USER_AUTH_REQUIRED' });
    return;
  }
  if (req.method !== 'GET') {
    sendJson(res, 405, { code: 'METHOD_NOT_ALLOWED' }, { Allow: 'GET' });
    return;
  }
  if (req.headers.origin !== undefined && !isSameOrigin(req)) {
    sendJson(res, 403, { code: 'USER_ORIGIN_REJECTED' });
    return;
  }
  const sessionTag = userChatSessionTag(userPersistencePrincipal);
  if (requestUrl.pathname === '/user/chat/session') {
    ctx.authenticationOutcome = 'authenticated';
    sendJson(res, 200, { sessionTag });
    return;
  }
  if (requestUrl.pathname === '/user/chat/tasks') {
    const supplied = req.headers['x-orient-user-chat-session'];
    if (typeof supplied !== 'string' || !/^[a-f0-9]{64}$/.test(supplied) ||
        !timingSafeEqual(Buffer.from(supplied), Buffer.from(sessionTag))) {
      ctx.authenticationOutcome = 'unauthenticated';
      sendJson(res, 401, { code: 'USER_AUTH_REQUIRED' });
      return;
    }
    ctx.authenticationOutcome = 'authenticated';
    // Reuse only the bounded list projection, explicitly passing the
    // verified user principal. Detail can expose project audit summaries.
    if (!validTaskRead(req)) {
      sendJson(res, 400, { code: 'VALIDATION_ERROR' }, { Connection: 'close' });
      return;
    }
    const admission = taskAdmission.take(userPersistencePrincipal);
    if (admission.retryAfter) {
      sendJson(res, 429, { code: 'TASK_READ_LIMIT' }, { 'Retry-After': String(admission.retryAfter) });
      return;
    }
    try {
      await agentRoutes.tasks(req, res, userPersistencePrincipal, {
        current: () => {
          const fresh = userSessionResolver(req);
          return fresh?.userId === userPersistencePrincipal.userId &&
            fresh.sessionId === userPersistencePrincipal.sessionId;
        }
      });
    } finally {
      admission.release();
    }
    return;
  }
  ctx.authenticationOutcome = 'authenticated';
  const script = requestUrl.pathname === '/user/chat.js';
  res.writeHead(200, {
    'Content-Type': script ? 'application/javascript; charset=utf-8' : 'text/html; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
    'Pragma': 'no-cache',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy': "default-src 'none'; img-src 'self'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'"
  });
  res.end(require('node:fs').readFileSync(require('node:path').join(ctx.httpDirectory, script ? 'user-chat.js' : 'user-chat.html'), 'utf8'));
  return;
}

function workbench(ctx, req, res, requestUrl) {
  const { ownerAuth, ownerSession } = ctx;
  if (!ownerSession) {
    res.writeHead(302, { Location: '/auth?mode=owner', 'Cache-Control': 'no-store' });
    res.end();
    return;
  }
  if (typeof ownerAuth.status === 'function' && ownerAuth.status().passwordChangeRequired) {
    res.writeHead(302, { Location: '/owner.html', 'Cache-Control': 'no-store' });
    res.end();
    return;
  }
  if (requestUrl.pathname === '/chat.js') {
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'none'; script-src 'self'; base-uri 'none'" });
    res.end(require('node:fs').readFileSync(require('node:path').join(ctx.httpDirectory, 'chat.js'), 'utf8'));
    return;
  }
  if (requestUrl.pathname === '/workbench.js') {
    res.writeHead(200, {
      'Content-Type': 'application/javascript; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'none'; script-src 'self'; base-uri 'none'"
    });
    res.end(require('node:fs').readFileSync(require('node:path').join(ctx.httpDirectory, 'workbench.js'), 'utf8'));
    return;
  }
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
    'Pragma': 'no-cache',
    'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY'
  });
  res.end(require('node:fs').readFileSync(require('node:path').join(ctx.httpDirectory, requestUrl.pathname === '/chat' ? 'chat.html' : 'workbench.html'), 'utf8'));
  return;
}

async function login(ctx, req, res, requestUrl) {
  const { ownerAuth, isSameOrigin, activityAudit, recordAuthenticationActivity } = ctx;
  ctx.authenticationOutcome = 'unauthenticated';
  if (!ownerAuth || !ownerAuth.enabled) {
    sendJson(res, 503, { ok: false, code: 'OWNER_AUTH_NOT_CONFIGURED', message: 'لم يتم إعداد كلمة مرور المالك محليًا.' });
    return;
  }
  if (!isSameOrigin(req)) {
    ctx.authenticationOutcome = 'csrf_rejected';
    sendJson(res, 403, { ok: false, code: 'OWNER_ORIGIN_REJECTED', message: 'تم رفض مصدر الطلب.' });
    return;
  }
  const rawBody = await readBody(req, 4096);
  let payload;
  try {
    payload = JSON.parse(rawBody || '{}');
  } catch (_) {
    sendJson(res, 400, { ok: false, code: 'INVALID_JSON', message: 'صيغة الطلب غير صحيحة.' });
    return;
  }
  const result = await ownerAuth.login({
    email: typeof payload.email === 'string' ? payload.email : undefined,
    password: payload.password,
    sourceIp: req.socket?.remoteAddress || 'unknown'
  });
  if (!result.ok) {
    ctx.authenticationOutcome = 'owner_login_failed';
    if (result.code === 'OWNER_LOGIN_FAILED') {
      void recordAuthenticationActivity(activityAudit, 'owner_login_failed');
    }
    const status = ['OWNER_LOGIN_RATE_LIMITED', 'OWNER_SESSION_LIMIT_REACHED'].includes(result.code) ? 429 : 401;
    sendJson(res, status, { ok: false, code: result.code, message: 'تعذر تسجيل الدخول.' });
    return;
  }
  ctx.authenticationOutcome = 'owner_login_success';
  void recordAuthenticationActivity(activityAudit, 'owner_login_success');
  const secure = req.socket?.encrypted ? '; Secure' : '';
  const maxAge = Math.max(1, Math.floor((result.expiresAt - Date.now()) / 1000));
  sendJson(res, 200, { ok: true, csrfToken: result.csrfToken, expiresAt: result.expiresAt, passwordChangeRequired: result.passwordChangeRequired === true }, {
    'Set-Cookie': 'orient_owner_session=' + result.token + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=' + maxAge + secure
  });
  return;
}

module.exports = { dashboardPage, dashboardScript, userChat, workbench, login };
