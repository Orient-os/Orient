const http = require('http');
const { randomUUID, randomBytes, createHmac, timingSafeEqual } = require('node:crypto');
const { URL } = require('url');

const AppError = require('../../core/errors/AppError');
const logger = require('../../core/logging/logger');
const isSameOrigin = require('./same-origin');
const recordAuthenticationActivity = require('./record-authentication-activity');
const { createAccessAuditEvent } = require('../../core/security/access-audit-event');
const { createPersistencePrincipal } = require('../../core/security/persistence-principal');
const { OWNER_PASSWORD_POLICY_MESSAGE } = require('../../core/security/password-policy');
const { validateBrowserRuntimeRequest, validateLocalRuntimeRequest } = require('./browser-runtime-origin-policy');

const BROWSER_RUNTIME_PREFLIGHTS = new Map([
  ['/browser-runtime/version', { methods: ['GET'], headers: [] }],
  ['/browser-runtime/pair/request', { methods: ['POST'], headers: ['content-type'] }],
  ['/browser-runtime/pair/status', { methods: ['POST'], headers: ['content-type'] }],
  ['/browser-runtime/session', { methods: ['GET', 'DELETE'], headers: ['authorization', 'x-orient-api-version'] }]
]);

function browserRuntimePreflight(req, pathname) {
  const policy = BROWSER_RUNTIME_PREFLIGHTS.get(pathname);
  const method = req.headers['access-control-request-method'];
  const headerNames = req.headers['access-control-request-headers'];
  const headers = headerNames === undefined ? [] : headerNames.toLowerCase().split(',').map(name => name.trim());
  if (!policy?.methods.includes(method) || !headers.every(name => policy.headers.includes(name))) return null;

  const response = {
    'Access-Control-Allow-Methods': method,
    'Access-Control-Max-Age': '600',
    Vary: 'Origin, Access-Control-Request-Method, Access-Control-Request-Headers, Access-Control-Request-Private-Network'
  };
  if (headers.length) response['Access-Control-Allow-Headers'] = headers.join(', ');
  if (req.headers['access-control-request-private-network'] === 'true') {
    response['Access-Control-Allow-Private-Network'] = 'true';
  }
  return response;
}

function readBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let body = '';
    let size = 0;

    req.on('data', chunk => {
      size += chunk.length;

      if (size > maxBytes) {
        reject(
          new AppError(
            'Request body too large',
            413,
            'REQUEST_TOO_LARGE'
          )
        );

        req.destroy();
        return;
      }

      body += chunk.toString();
    });

    req.on('end', () => resolve(body));

    req.on('error', reject);
  });
}


function parseCookies(header = '') {
  const cookies = Object.create(null);
  for (const part of String(header).split(';')) {
    const index = part.indexOf('=');
    if (index <= 0) continue;
    const name = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (/^[A-Za-z0-9_-]{1,80}$/.test(name)) cookies[name] = value;
  }
  return cookies;
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Pragma': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    ...extraHeaders
  });
  res.end(JSON.stringify(payload));
}

const MEMORY_MUTATIONS = new Set(['/memory/add', '/memory/delete']);
const RUNTIME_MUTATIONS = new Set(['/api/v1/tasks', '/agent', ...MEMORY_MUTATIONS]);


function projectOwnerMetrics(snapshot) {
 const count=v=>{if(!Number.isSafeInteger(v)||v<0)throw Object.assign(new Error('Invalid metrics count'),{code:'OWNER_METRICS_SOURCE_INVALID'});return v;};
 const date=v=>typeof v==='string'&&Number.isFinite(Date.parse(v))?new Date(v).toISOString():null;
 if(!snapshot||snapshot.apiVersion!==1||!snapshot.summary||!snapshot.windows)throw Object.assign(new Error('Invalid metrics snapshot'),{code:'OWNER_METRICS_SOURCE_INVALID'});
 const keys=['registeredAccounts','newAccountsLast7Days','disabledAccounts','successfulLogins','failedLogins','serverErrors'];
 if(Object.keys(snapshot.summary).length!==keys.length||keys.some(k=>!Object.hasOwn(snapshot.summary,k)))throw Object.assign(new Error('Invalid aggregate shape'),{code:'OWNER_METRICS_SOURCE_INVALID'});
 const summary=Object.fromEntries(keys.map(k=>[k,count(snapshot.summary[k])])),windows={};
 for(const [k,v] of Object.entries(snapshot.windows)){if(k==='accountState'){const asOf=date(v?.asOf);if(!asOf)throw Error('Invalid window');windows[k]={asOf};}else{const since=date(v?.since),until=date(v?.until);if(!since||!until||Date.parse(since)>Date.parse(until))throw Error('Invalid window');windows[k]={since,until};}}
 const generatedAt=date(snapshot.generatedAt);
 if(!generatedAt||Object.keys(windows).length!==4||!['accountState','newAccounts','authentication','serverErrors'].every(k=>windows[k])||windows.accountState.asOf!==generatedAt||['newAccounts','authentication','serverErrors'].some(k=>windows[k].until!==generatedAt))throw Object.assign(new Error('Invalid metrics windows'),{code:'OWNER_METRICS_SOURCE_INVALID'});
 return{apiVersion:1,generatedAt,windows,summary};
}

function createServer({ memoryRoutes, agentRoutes, accessAudit = null, actionAudit = null, activityAudit = null, ownerAuth = null, ownerMetrics = null, ownerProfile = null, providerRoutes = null, ownerChatStore = null, ownerAttachmentStore = null, ownerChatHistoryResolver = null, websiteHandler = null, userSessionResolver = null, callerScopedTaskReads = false, answerOnlySessionEnabled = false, personalDraft = null, userAnswerStoreAccess = null, userChatLifecycle = null, browserRuntimeGateway = null, browserRuntimeVersion = 'unknown', unsandboxedExecution = false, tenantId = 'local', ownerId = 'owner' }) {
  // The new family has no handler at all when disabled. The negative
  // namespace gate prevents fallthrough into existing owner/generic routes.
  const answerRoutes=answerOnlySessionEnabled===true&&ownerAuth?.enabled===true&&
    typeof userSessionResolver==='function'
    ? require('./routes/user-answer-session.routes').createUserAnswerRoutes({userSessionResolver,tenantId,storeAccess:userAnswerStoreAccess,lifecycle:userChatLifecycle,personalDraft})
    : null;
  // A non-authorizing, process-local binding prevents an already-open chat tab
  // from reading tasks using a replacement account's cookie.
  const { validTaskRead, createTaskAdmission } = require('./task-admission');
  const taskAdmission = createTaskAdmission();
  const userChatSessionKey = randomBytes(32);
  const userChatSessionTag = principal => createHmac('sha256', userChatSessionKey)
    .update(JSON.stringify([principal.tenantId, principal.userId, principal.sessionId]))
    .digest('hex');
  return http.createServer(async (req, res) => {
    const requestStartedAt = Date.now();
    const requestId = randomUUID();
    const requestUrl = new URL(
      req.url,
      'http://localhost'
    );
    let authenticationOutcome = 'not_evaluated';
    const browserRuntimePairingPagePath =
      requestUrl.pathname === '/runtime/pairing' ||
      requestUrl.pathname === '/runtime-pairing.js';
    const browserRuntimeApiPath = requestUrl.pathname.startsWith('/browser-runtime/');
    const browserRuntimePath = browserRuntimePairingPagePath || browserRuntimeApiPath;
    const answerChatNamespace = requestUrl.pathname === '/api/v1/user/chat' || requestUrl.pathname.startsWith('/api/v1/user/chat/');

    res.setHeader('X-Request-ID', requestId);
    // Never keep a rejected, potentially oversized upload connection alive.
    if (req.method === 'POST' && requestUrl.pathname === '/owner/chat/attachments') {
      res.setHeader('Connection', 'close');
    }
    if (unsandboxedExecution === true) {
      res.setHeader('X-ORIENT-Unsandboxed', 'true');
    }
    res.on('finish', () => {
      const dashboardPoll = authenticationOutcome === 'authenticated' && req.method === 'GET' &&
        (requestUrl.pathname === '/owner/metrics' || requestUrl.pathname === '/owner/audit');
      if (!dashboardPoll && accessAudit && typeof accessAudit.record === 'function') {
        const event = createAccessAuditEvent({
          requestId,
          sourceIp: req.socket?.remoteAddress,
          method: req.method,
          pathname: answerChatNamespace ? '/api/v1/user/chat' : browserRuntimePath ? '/browser-runtime' : requestUrl.pathname,
          statusCode: res.statusCode,
          userAgent: browserRuntimePath || answerChatNamespace ? undefined : req.headers['user-agent'],
          durationMs: Date.now() - requestStartedAt,
          authenticationOutcome
        });
        Promise.resolve(accessAudit.record(event)).catch(() => {
          logger.error('Access audit write failed', { code: 'ACCESS_AUDIT_WRITE_FAILED' });
        });
      }
      if (res.statusCode >= 500 && typeof activityAudit?.recordServerError === 'function') {
        Promise.resolve(activityAudit.recordServerError()).catch(() => {
          logger.error('Server activity write failed', { code: 'SERVER_ACTIVITY_WRITE_FAILED' });
        });
      }
    });

    async function recordBrowserAction(type, tool) {
      if (actionAudit) {
        try {
          await actionAudit.record({ type, actionId: requestId, tool });
        } catch {
          logger.error('Browser Runtime action audit failed', { code: 'ACTION_AUDIT_UNAVAILABLE' });
        }
      }
    }

    async function rejectBrowserPolicy(code) {
      await recordBrowserAction('action.denied', 'browser-runtime.connection');
      sendJson(res, 403, { ok: false, code });
    }

    try {
      if (answerRoutes && typeof personalDraft === 'function' && req.method === 'GET' && req.url === '/') {
        if (!validateLocalRuntimeRequest(req).ok) {
          sendJson(res, 403, { code: 'USER_ORIGIN_REJECTED' });
          return;
        }
        res.writeHead(302, { Location: '/assistant', 'Cache-Control': 'no-store' });
        res.end();
        return;
      }
      if (answerRoutes && typeof personalDraft === 'function' &&
          (requestUrl.pathname === '/assistant' || requestUrl.pathname.startsWith('/assistant/'))) {
        require('./personal/serve')(req, res);
        return;
      }
      if(answerChatNamespace){
        if(!answerRoutes){
          sendJson(res,404,{code:'USER_CHAT_UNAVAILABLE'});return;
        }
        if(requestUrl.pathname==='/api/v1/user/chat/session'){
          if(req.method!=='GET'){
            sendJson(res,405,{code:'METHOD_NOT_ALLOWED'},{Allow:'GET'});return;
          }
          const result=answerRoutes.session(req);
          authenticationOutcome=result.authenticationOutcome;
          sendJson(res,result.status,result.ok?result.payload:{code:result.code});return;
        }
        const controller=new AbortController();
        const context={signal:controller.signal,transport:{req,res},lease:null,check:null};
        const disconnected=()=>{if(!res.writableFinished)controller.abort();};
        const aborted=()=>controller.abort();
        res.once('close',disconnected);req.once('aborted',aborted);req.once('error',aborted);
        if(res.destroyed||req.aborted)controller.abort();
        try{
          let result=answerRoutes.turn?await answerRoutes.turn(req,requestUrl.pathname,context):null;
          // The handler's own response check precedes an await boundary.
          // Recheck the exact session/lease in this continuation, then send
          // synchronously. A disconnected response must not receive text.
          if(controller.signal.aborted||res.destroyed)return;
          if(context.check)result=context.check()??result;
          if(!result){sendJson(res,404,{code:'USER_CHAT_UNAVAILABLE'});return;}
          authenticationOutcome=result.authenticationOutcome;
          sendJson(res,result.status,result.payload??{code:result.code},{
            ...(result.close?{Connection:'close'}:{}),...(result.allow?{Allow:result.allow}:{}),
            ...(result.retryAfter?{'Retry-After':String(result.retryAfter)}:{})});
          return;
        }finally{
          res.removeListener('close',disconnected);req.removeListener('aborted',aborted);req.removeListener('error',aborted);
          if(context.lease)userChatLifecycle?.release(context.lease);
        }
      }
      const requestCookies = parseCookies(req.headers.cookie);
      const ownerCookie = requestCookies.orient_owner_session;
      const userSession = (!ownerCookie || !ownerAuth) &&
        typeof userSessionResolver === 'function'
        ? userSessionResolver(req)
        : null;
      const userPersistencePrincipal = userSession
        ? createPersistencePrincipal({
            tenantId, userId: userSession.userId, role: 'user', sessionId: userSession.sessionId
          })
        : null;
      req.persistencePrincipal = userPersistencePrincipal;

      if (browserRuntimePairingPagePath) {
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
          res.end(require('node:fs').readFileSync(require('node:path').join(__dirname, 'browser-runtime-pairing.html'), 'utf8'));
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'application/javascript; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
          'Content-Security-Policy': "default-src 'none'; script-src 'self'; base-uri 'none'"
        });
        res.end(require('node:fs').readFileSync(require('node:path').join(__dirname, 'browser-runtime-pairing.js'), 'utf8'));
        return;
      }

      if (requestUrl.pathname.startsWith('/browser-runtime/local/')) {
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
          authenticationOutcome = 'unauthenticated';
          sendJson(res, 401, { ok: false, code: 'BROWSER_LOCAL_AUTH_REQUIRED' });
          return;
        }
        authenticationOutcome = 'authenticated';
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
          authenticationOutcome = 'csrf_rejected';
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

      if (browserRuntimeApiPath) {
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

      // Explicit route ownership for the unified listener: website auth/API and
      // public assets are delegated before Runtime routes, while /owner and all
      // /owner/* operational endpoints remain owned by the Runtime.
      const websitePagePaths = new Set([
        '/', '/index.html', '/auth', '/auth/', '/auth.html',
        '/account', '/account/', '/account.html', '/owner.html',
        '/dashboard.html', '/favicon.ico', '/robots.txt', '/sitemap.xml'
      ]);
      const websiteApiPath = requestUrl.pathname.startsWith('/api/auth/') ||
        requestUrl.pathname.startsWith('/api/owner/');
      const websiteAssetPath = /\.(?:css|js|svg|png|ico|webp|woff2?)$/i.test(requestUrl.pathname) &&
        !['/owner-dashboard.js', '/command-scene.js', '/workbench.js', '/chat.js'].includes(requestUrl.pathname);
      const userChatPath = ['/user/chat', '/user/chat.js', '/user/chat/session', '/user/chat/tasks'].includes(requestUrl.pathname);
      const isRuntimeOwnedPath = userChatPath || requestUrl.pathname === '/owner' ||
        requestUrl.pathname === '/workbench' || requestUrl.pathname === '/workbench.js' ||
        requestUrl.pathname === '/chat' || requestUrl.pathname === '/chat.js' ||
        requestUrl.pathname.startsWith('/owner/') ||
        requestUrl.pathname.startsWith('/api/v1/') ||
        requestUrl.pathname.startsWith('/executions/') ||
        requestUrl.pathname === '/memory' || requestUrl.pathname.startsWith('/memory/') ||
        ['/agent', '/dashboard', '/owner-dashboard.js', '/command-scene.js'].includes(requestUrl.pathname);
      const websiteOwnsRequest = websiteHandler &&
        !isRuntimeOwnedPath &&
        (websitePagePaths.has(requestUrl.pathname) || websiteApiPath || websiteAssetPath);
      if (websiteOwnsRequest) {
        await websiteHandler(req, res);
        return;
      }

      if (req.method === 'GET' && requestUrl.pathname === '/owner') {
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
        res.end(require('fs').readFileSync(require('path').join(__dirname, 'owner-dashboard.html'), 'utf8'));
        return;
      }

      if (req.method === 'GET' && requestUrl.pathname === '/owner-dashboard.js') {
        res.writeHead(200, {
          'Content-Type': 'application/javascript; charset=utf-8',
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'no-store',
          'Referrer-Policy': 'no-referrer',
          'Content-Security-Policy': "default-src 'none'; script-src 'self'; base-uri 'none'"
        });
        res.end(require('fs').readFileSync(require('path').join(__dirname, 'owner-dashboard.js'), 'utf8'));
        return;
      }

      const ownerSession = ownerAuth && ownerAuth.enabled
        ? ownerAuth.authenticate(ownerCookie)
        : null;
      // Issue persistence identity from trusted server configuration and
      // authenticated server-side sessions only. Client body/query/header identity
      // fields are never read. Only scoped v1 task reads accept user sessions.
      const ownerPersistencePrincipal = ownerSession
        ? createPersistencePrincipal({
            tenantId, userId: ownerId, role: 'owner', sessionId: ownerSession.sessionId
          })
        : null;
      req.persistencePrincipal = ownerPersistencePrincipal || userPersistencePrincipal;

      // Distinct from the owner chat: this route family never runs a task,
      // invokes a model, reads owner history, or stores conversation content.
      if (userChatPath) {
        if (!callerScopedTaskReads || !ownerAuth?.enabled) {
          sendJson(res, 404, { code: 'USER_CHAT_UNAVAILABLE' });
          return;
        }
        const cookieNames = String(req.headers.cookie || '').split(';')
          .map(part => part.split('=', 1)[0].trim());
        if (!userPersistencePrincipal || cookieNames.filter(name => name === 'orient_user_session').length !== 1 ||
            cookieNames.includes('orient_owner_session')) {
          authenticationOutcome = 'unauthenticated';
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
          authenticationOutcome = 'authenticated';
          sendJson(res, 200, { sessionTag });
          return;
        }
        if (requestUrl.pathname === '/user/chat/tasks') {
          const supplied = req.headers['x-orient-user-chat-session'];
          if (typeof supplied !== 'string' || !/^[a-f0-9]{64}$/.test(supplied) ||
              !timingSafeEqual(Buffer.from(supplied), Buffer.from(sessionTag))) {
            authenticationOutcome = 'unauthenticated';
            sendJson(res, 401, { code: 'USER_AUTH_REQUIRED' });
            return;
          }
          authenticationOutcome = 'authenticated';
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
        authenticationOutcome = 'authenticated';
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
        res.end(require('node:fs').readFileSync(require('node:path').join(__dirname, script ? 'user-chat.js' : 'user-chat.html'), 'utf8'));
        return;
      }

      if (req.method === 'GET' &&
          (requestUrl.pathname === '/workbench' || requestUrl.pathname === '/workbench.js' || requestUrl.pathname === '/chat' || requestUrl.pathname === '/chat.js')) {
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
          res.end(require('node:fs').readFileSync(require('node:path').join(__dirname, 'chat.js'), 'utf8'));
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
          res.end(require('node:fs').readFileSync(require('node:path').join(__dirname, 'workbench.js'), 'utf8'));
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
        res.end(require('node:fs').readFileSync(require('node:path').join(__dirname, requestUrl.pathname === '/chat' ? 'chat.html' : 'workbench.html'), 'utf8'));
        return;
      }

      // User sessions never authorize Runtime-owned paths, including memory
      // routes. The normal ownerAuth gate remains responsible when configured.
      if (userPersistencePrincipal && isRuntimeOwnedPath && !ownerAuth) {
        authenticationOutcome = 'unauthenticated';
        sendJson(res, 401, { ok: false, code: 'OWNER_AUTH_REQUIRED', message: 'يلزم تسجيل دخول المالك.' });
        return;
      }

      if (req.method === 'POST' && requestUrl.pathname === '/owner/login') {
        authenticationOutcome = 'unauthenticated';
        if (!ownerAuth || !ownerAuth.enabled) {
          sendJson(res, 503, { ok: false, code: 'OWNER_AUTH_NOT_CONFIGURED', message: 'لم يتم إعداد كلمة مرور المالك محليًا.' });
          return;
        }
        if (!isSameOrigin(req)) {
          authenticationOutcome = 'csrf_rejected';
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
          authenticationOutcome = 'owner_login_failed';
          if (result.code === 'OWNER_LOGIN_FAILED') {
            void recordAuthenticationActivity(activityAudit, 'owner_login_failed');
          }
          const status = ['OWNER_LOGIN_RATE_LIMITED', 'OWNER_SESSION_LIMIT_REACHED'].includes(result.code) ? 429 : 401;
          sendJson(res, status, { ok: false, code: result.code, message: 'تعذر تسجيل الدخول.' });
          return;
        }
        authenticationOutcome = 'owner_login_success';
        void recordAuthenticationActivity(activityAudit, 'owner_login_success');
        const secure = req.socket?.encrypted ? '; Secure' : '';
        const maxAge = Math.max(1, Math.floor((result.expiresAt - Date.now()) / 1000));
        sendJson(res, 200, { ok: true, csrfToken: result.csrfToken, expiresAt: result.expiresAt, passwordChangeRequired: result.passwordChangeRequired === true }, {
          'Set-Cookie': 'orient_owner_session=' + result.token + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=' + maxAge + secure
        });
        return;
      }

      if (requestUrl.pathname.startsWith('/owner/')) {
        if (!ownerAuth || !ownerAuth.enabled) {
          sendJson(res, 503, { ok: false, code: 'OWNER_AUTH_NOT_CONFIGURED', message: 'لم يتم إعداد مصادقة المالك.' });
          return;
        }
        if (!ownerSession) {
          authenticationOutcome = 'unauthenticated';
          sendJson(res, 401, { ok: false, code: 'OWNER_AUTH_REQUIRED', message: 'يلزم تسجيل دخول المالك.' }, {
            'Set-Cookie': 'orient_owner_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0' + (req.socket?.encrypted ? '; Secure' : '')
          });
          return;
        }
        authenticationOutcome = 'authenticated';

        if (req.method === 'GET' && requestUrl.pathname === '/owner/session') {
          sendJson(res, 200, {
            ok: true, csrfToken: ownerSession.csrfToken, expiresAt: ownerSession.expiresAt,
            passwordChangeRequired: typeof ownerAuth.status === 'function' && ownerAuth.status().passwordChangeRequired
          });
          return;
        }

        if (req.method === 'POST' && requestUrl.pathname === '/owner/password') {
          if (!isSameOrigin(req) || !ownerAuth.verifyCsrf(ownerSession, req.headers['x-orient-csrf'])) {
            authenticationOutcome = 'csrf_rejected';
            sendJson(res, 403, { ok: false, code: 'OWNER_CSRF_REJECTED', message: 'تم رفض الطلب لأسباب أمنية.' });
            return;
          }
          const rawBody = await readBody(req, 4096);
          let payload;
          try { payload = JSON.parse(rawBody || '{}'); } catch (_) {
            sendJson(res, 400, { ok: false, code: 'INVALID_JSON', message: 'صيغة الطلب غير صحيحة.' });
            return;
          }
          const result = await ownerAuth.changePassword({
            token: ownerCookie, password: payload.password, confirmPassword: payload.confirmPassword
          });
          if (!result.ok) {
            const status = result.code === 'OWNER_AUTH_REQUIRED' ? 401 :
              ['OWNER_PASSWORD_POLICY_REJECTED', 'OWNER_PASSWORD_CONFIRMATION_MISMATCH', 'OWNER_PASSWORD_REUSE_REJECTED'].includes(result.code) ? 400 : 500;
            sendJson(res, status, { ok: false, code: result.code, message: result.code === 'OWNER_PASSWORD_POLICY_REJECTED' ? OWNER_PASSWORD_POLICY_MESSAGE : 'تعذر تغيير كلمة المرور.' });
            return;
          }
          const secure = req.socket?.encrypted ? '; Secure' : '';
          const maxAge = Math.max(1, Math.floor((result.expiresAt - Date.now()) / 1000));
          sendJson(res, 200, { ok: true, csrfToken: result.csrfToken, expiresAt: result.expiresAt, passwordChangeRequired: false }, {
            'Set-Cookie': 'orient_owner_session=' + result.token + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=' + maxAge + secure
          });
          return;
        }

        if (typeof ownerAuth.status === 'function' && ownerAuth.status().passwordChangeRequired &&
            !['/owner/logout'].includes(requestUrl.pathname)) {
          sendJson(res, 403, { ok: false, code: 'OWNER_PASSWORD_CHANGE_REQUIRED', message: 'يجب تغيير كلمة مرور المالك قبل المتابعة.' });
          return;
        }

        if (req.method === 'POST' && requestUrl.pathname === '/owner/chat/attachments') {
          if (!ownerAttachmentStore) {
            sendJson(res, 404, { ok: false, code: 'OWNER_ROUTE_NOT_FOUND', message: 'المسار غير موجود.' });
            return;
          }
          if (!isSameOrigin(req) || !ownerAuth.verifyCsrf(ownerSession, req.headers['x-orient-csrf'])) {
            authenticationOutcome = 'csrf_rejected';
            sendJson(res, 403, { ok: false, code: 'OWNER_CSRF_REJECTED', message: 'تم رفض الطلب لأسباب أمنية.' });
            return;
          }
          await require('./routes/owner-attachment-intake.routes').handleOwnerAttachmentIntake(req, res, {
            store: ownerAttachmentStore, principal: ownerPersistencePrincipal, sendJson
          });
          return;
        }

        if (providerRoutes && typeof providerRoutes.handle === 'function') {
          const handled = await providerRoutes.handle(req, res, {
            isSameOrigin,
            verifyCsrf: () => ownerAuth.verifyCsrf(ownerSession, req.headers['x-orient-csrf']),
            readBody,
            sendJson
          });
          if (handled) return;
        }

        if (req.method === 'GET' && requestUrl.pathname === '/owner/chat/history') {
          if (!ownerChatStore || typeof ownerChatStore.list !== 'function') {
            sendJson(res, 503, { ok: false, code: 'OWNER_CHAT_HISTORY_UNAVAILABLE', message: 'سجل المحادثة غير متاح حاليًا.' });
            return;
          }
          try {
            let messages = await ownerChatStore.list(ownerPersistencePrincipal);
            if (typeof ownerChatHistoryResolver === 'function') {
              await ownerChatHistoryResolver(messages, ownerPersistencePrincipal);
              messages = await ownerChatStore.list(ownerPersistencePrincipal);
            }
            sendJson(res, 200, { ok: true, messages });
          } catch (error) {
            logger.error('Owner chat history read failed', { code: error.code || 'OWNER_CHAT_HISTORY_READ_FAILED' });
            sendJson(res, 503, { ok: false, code: 'OWNER_CHAT_HISTORY_UNAVAILABLE', message: 'تعذر قراءة سجل المحادثة.' });
          }
          return;
        }

        if (req.method === 'DELETE' && requestUrl.pathname === '/owner/chat/history') {
          if (!isSameOrigin(req) || !ownerAuth.verifyCsrf(ownerSession, req.headers['x-orient-csrf'])) {
            authenticationOutcome = 'csrf_rejected';
            sendJson(res, 403, { ok: false, code: 'OWNER_CSRF_REJECTED', message: 'تم رفض الطلب لأسباب أمنية.' });
            return;
          }
          if (!ownerChatStore || typeof ownerChatStore.clear !== 'function') {
            sendJson(res, 503, { ok: false, code: 'OWNER_CHAT_DELETE_UNAVAILABLE', message: 'حذف سجل المحادثة غير متاح حاليًا.' });
            return;
          }
          let finishAttachmentClear;
          try {
            // Fence staged uploads before clearing the associated history.
            if (ownerAttachmentStore) finishAttachmentClear = ownerAttachmentStore.beginClear(ownerPersistencePrincipal);
            await ownerChatStore.clear(ownerPersistencePrincipal);
            sendJson(res, 200, { ok: true, cleared: true });
          } catch (error) {
            logger.error('Owner chat history deletion failed', { code: error.code || 'OWNER_CHAT_DELETE_FAILED' });
            sendJson(res, 503, { ok: false, code: 'OWNER_CHAT_DELETE_FAILED', message: 'تعذر حذف سجل المحادثة.' });
          } finally {
            finishAttachmentClear?.();
          }
          return;
        }

        if (requestUrl.pathname === '/owner/profile' && ['GET', 'PUT'].includes(req.method)) {
          if (!ownerProfile || typeof ownerProfile.get !== 'function' || typeof ownerProfile.update !== 'function') {
            sendJson(res, 503, { ok: false, code: 'OWNER_PROFILE_UNAVAILABLE', message: 'ملف عمل المالك غير متاح حاليًا.' });
            return;
          }
          if (req.method === 'GET') {
            try {
              sendJson(res, 200, { ok: true, profile: await ownerProfile.get(ownerPersistencePrincipal) });
            } catch (error) {
              logger.error('Owner work profile read failed', { code: error.code || 'OWNER_PROFILE_READ_FAILED' });
              sendJson(res, 503, { ok: false, code: 'OWNER_PROFILE_UNAVAILABLE', message: 'تعذر قراءة ملف عمل المالك.' });
            }
            return;
          }
          if (!isSameOrigin(req) || !ownerAuth.verifyCsrf(ownerSession, req.headers['x-orient-csrf'])) {
            authenticationOutcome = 'csrf_rejected';
            sendJson(res, 403, { ok: false, code: 'OWNER_CSRF_REJECTED', message: 'تم رفض الطلب لأسباب أمنية.' });
            return;
          }
          if (!String(req.headers['content-type'] || '').toLowerCase().includes('application/json')) {
            sendJson(res, 415, { ok: false, code: 'JSON_REQUIRED', message: 'يلزم إرسال ملف العمل بصيغة JSON.' });
            return;
          }
          let payload;
          try {
            payload = JSON.parse(await readBody(req, 8192) || '{}');
          } catch (error) {
            if (error.code === 'REQUEST_TOO_LARGE') {
              sendJson(res, 413, { ok: false, code: 'REQUEST_TOO_LARGE', message: 'حجم ملف العمل أكبر من المسموح.' });
              return;
            }
            sendJson(res, 400, { ok: false, code: 'INVALID_JSON', message: 'صيغة الطلب غير صحيحة.' });
            return;
          }
          try {
            const profile = await ownerProfile.update(payload, ownerPersistencePrincipal);
            sendJson(res, 200, { ok: true, profile });
          } catch (error) {
            const invalid = String(error.code || '').startsWith('OWNER_PROFILE_') && error.code !== 'OWNER_PROFILE_STORAGE_INVALID';
            sendJson(res, invalid ? 400 : 503, {
              ok: false,
              code: error.code || 'OWNER_PROFILE_WRITE_FAILED',
              message: invalid ? 'بيانات ملف العمل غير صالحة.' : 'تعذر حفظ ملف عمل المالك.'
            });
          }
          return;
        }

        const ownerChatStreamMatch = requestUrl.pathname.match(/^\/owner\/chat\/([A-Za-z0-9_-]{1,200})\/stream$/);
        if (req.method === 'GET' && ownerChatStreamMatch) {
          if (!agentRoutes || typeof agentRoutes.taskStream !== 'function') {
            sendJson(res, 503, { ok: false, code: 'OWNER_CHAT_STREAM_UNAVAILABLE', message: 'بث المحادثة غير متاح حاليًا.' });
            return;
          }
          await agentRoutes.taskStream(req, res, ownerChatStreamMatch[1], ownerPersistencePrincipal);
          return;
        }

        const ownerChatResponseMatch = requestUrl.pathname.match(/^\/owner\/chat\/([A-Za-z0-9_-]{1,200})\/response$/);
        if (req.method === 'GET' && ownerChatResponseMatch) {
          if (!agentRoutes || typeof agentRoutes.taskResponse !== 'function') {
            sendJson(res, 503, { ok: false, code: 'RUNTIME_RESPONSE_UNAVAILABLE', message: 'نتيجة Runtime غير متاحة حاليًا.' });
            return;
          }
          await agentRoutes.taskResponse(req, res, ownerChatResponseMatch[1], ownerPersistencePrincipal);
          return;
        }

        if (req.method === 'POST' && requestUrl.pathname === '/owner/chat') {
          if (!isSameOrigin(req) || !ownerAuth.verifyCsrf(ownerSession, req.headers['x-orient-csrf'])) {
            authenticationOutcome = 'csrf_rejected';
            sendJson(res, 403, { ok: false, code: 'OWNER_CSRF_REJECTED', message: 'تم رفض الطلب لأسباب أمنية.' });
            return;
          }
          if (!String(req.headers['content-type'] || '').toLowerCase().includes('application/json')) {
            sendJson(res, 415, { ok: false, code: 'JSON_REQUIRED', message: 'يلزم إرسال رسالة بصيغة JSON.' });
            return;
          }
          const rawBody = await readBody(req, 16384);
          let payload;
          try {
            payload = JSON.parse(rawBody || '{}');
          } catch (_) {
            sendJson(res, 400, { ok: false, code: 'INVALID_JSON', message: 'صيغة الطلب غير صحيحة.' });
            return;
          }
          const message = typeof payload?.message === 'string' ? payload.message.trim() : '';
          const displayMessage = payload?.displayMessage === undefined
            ? message
            : (typeof payload.displayMessage === 'string' ? payload.displayMessage.trim() : '');
          if (!message || message.length > 4000 || /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(message)) {
            sendJson(res, 400, { ok: false, code: 'INVALID_CHAT_MESSAGE', message: 'الرسالة المطلوبة إلى Runtime غير صالحة أو تتجاوز 4000 حرف.' });
            return;
          }
          if (!displayMessage || displayMessage.length > 4000 || /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(displayMessage)) {
            sendJson(res, 400, { ok: false, code: 'INVALID_CHAT_DISPLAY_MESSAGE', message: 'النص الظاهر في سجل المحادثة غير صالح أو يتجاوز 4000 حرف.' });
            return;
          }
          if (!agentRoutes || typeof agentRoutes.createTask !== 'function') {
            sendJson(res, 503, { ok: false, code: 'RUNTIME_UNAVAILABLE', message: 'Runtime غير متاح حاليًا.' });
            return;
          }
          // Identity, tenant, workspace, role, capability and approval are
          // deliberately derived server-side; only the bounded message becomes a goal.
          if (ownerChatStore && typeof ownerChatStore.append === 'function') {
            const suppliedId = req.headers['idempotency-key'];
            const messageId = typeof suppliedId === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(suppliedId)
              ? suppliedId
              : randomUUID();
            try {
              await ownerChatStore.append({ id: messageId, role: 'user', content: displayMessage }, ownerPersistencePrincipal);
              req.ownerChatMessageId = messageId;
            } catch (error) {
              if (error.code === 'OWNER_CHAT_IDEMPOTENCY_CONFLICT') {
                sendJson(res, 409, { ok: false, code: error.code, message: 'معرّف الرسالة مستخدم لمحتوى مختلف.' });
                return;
              }
              logger.error('Owner chat message persistence failed', { code: error.code || 'OWNER_CHAT_WRITE_FAILED' });
              sendJson(res, 503, { ok: false, code: 'OWNER_CHAT_HISTORY_UNAVAILABLE', message: 'تعذر حفظ الرسالة؛ لم تُرسل المهمة إلى Runtime.' });
              return;
            }
          }
          await agentRoutes.createTask(req, res, JSON.stringify({ goal: message }), {
            sessionId: ownerSession.sessionId
          }, ownerPersistencePrincipal);
          return;
        }

        if (req.method === 'GET' && ['/owner/action-audit', '/owner/action-audit/export'].includes(requestUrl.pathname)) {
          try {
            if (requestUrl.pathname.endsWith('/export')) {
              const contents = await actionAudit.export();
              res.writeHead(200, {
                'Content-Type': 'application/x-ndjson',
                'Content-Disposition': 'attachment; filename="agent-actions.jsonl"',
                'Cache-Control': 'no-store',
                'X-Content-Type-Options': 'nosniff'
              });
              res.end(contents);
            } else {
              sendJson(res, 200, { ok: true, events: await actionAudit.listRecent(100) });
            }
          } catch {
            logger.error('Action audit read failed', { code: 'ACTION_AUDIT_VIEW_UNAVAILABLE' });
            sendJson(res, 503, {
              ok: false, code: 'ACTION_AUDIT_VIEW_UNAVAILABLE', message: 'سجل أفعال الوكيل غير متاح.'
            });
          }
          return;
        }


        if (req.method === 'GET' && requestUrl.pathname === '/owner/metrics') {
          if (!ownerMetrics || typeof ownerMetrics.getSnapshot !== 'function') {
            sendJson(res, 503, { ok: false, code: 'OWNER_METRICS_UNAVAILABLE' });
            return;
          }
          try {
            const snapshot = await ownerMetrics.getSnapshot();
            sendJson(res, 200, projectOwnerMetrics(snapshot));
          } catch (error) {
            logger.error('Owner metrics read failed', { code: 'OWNER_METRICS_READ_FAILED' });
            sendJson(res, 503, { ok: false, code: 'OWNER_METRICS_UNAVAILABLE' });
          }
          return;
        }

        if (req.method === 'GET' && requestUrl.pathname === '/owner/activity') {
          if (!activityAudit || typeof activityAudit.listRecent !== 'function') {
            sendJson(res, 503, { ok: false, code: 'OWNER_ACTIVITY_UNAVAILABLE' });
            return;
          }
          try {
            const events = await activityAudit.listRecent(100);
            sendJson(res, 200, { ok: true, events });
          } catch (_) {
            logger.error('Owner activity read failed', { code: 'OWNER_ACTIVITY_READ_FAILED' });
            sendJson(res, 503, { ok: false, code: 'OWNER_ACTIVITY_UNAVAILABLE' });
          }
          return;
        }

        if (req.method === 'GET' && requestUrl.pathname === '/owner/audit') {
          if (!accessAudit || typeof accessAudit.listRecent !== 'function') {
            sendJson(res, 503, { ok: false, code: 'AUDIT_VIEW_UNAVAILABLE', message: 'سجل التدقيق غير متاح.' });
            return;
          }
          try {
            const events = await accessAudit.listRecent(100);
            sendJson(res, 200, { ok: true, events });
          } catch (error) {
            logger.error('Owner audit view failed', { code: error.code || 'OWNER_AUDIT_READ_FAILED' });
            sendJson(res, 503, { ok: false, code: 'AUDIT_VIEW_UNAVAILABLE', message: 'تعذر قراءة سجل التدقيق.' });
          }
          return;
        }

        if (req.method === 'GET' && requestUrl.pathname === '/owner/approvals') {
          if (!agentRoutes || typeof agentRoutes.pendingApprovals !== 'function') {
            sendJson(res, 503, { ok: false, code: 'APPROVAL_INBOX_UNAVAILABLE', message: 'صندوق الموافقات غير متاح.' });
            return;
          }
          await agentRoutes.pendingApprovals(req, res, ownerPersistencePrincipal);
          return;
        }

        const approvalDecisionMatch = requestUrl.pathname.match(/^\/owner\/approvals\/([A-Za-z0-9_-]{1,100})\/decision$/);
        if (req.method === 'GET' && approvalDecisionMatch) {
          if (!agentRoutes || typeof agentRoutes.getApprovalDecision !== 'function') {
            sendJson(res, 503, { ok: false, code: 'APPROVAL_DECISION_UNAVAILABLE', message: 'قراءة قرار الموافقة غير متاحة حاليًا.' });
            return;
          }
          await agentRoutes.getApprovalDecision(req, res, approvalDecisionMatch[1],
            requestUrl.searchParams.get('executionId'), ownerPersistencePrincipal);
          return;
        }

        if (req.method === 'POST' && approvalDecisionMatch) {
          if (!isSameOrigin(req) || !ownerAuth.verifyCsrf(ownerSession, req.headers['x-orient-csrf'])) {
            authenticationOutcome = 'csrf_rejected';
            sendJson(res, 403, { ok: false, code: 'OWNER_CSRF_REJECTED', message: 'تم رفض الطلب لأسباب أمنية.' });
            return;
          }
          if (!String(req.headers['content-type'] || '').toLowerCase().includes('application/json')) {
            sendJson(res, 415, { ok: false, code: 'JSON_REQUIRED', message: 'يلزم إرسال القرار بصيغة JSON.' });
            return;
          }
          let payload;
          try { payload = JSON.parse(await readBody(req, 8192) || '{}'); }
          catch (error) {
            const tooLarge = error.code === 'REQUEST_TOO_LARGE';
            sendJson(res, tooLarge ? 413 : 400, { ok: false, code: tooLarge ? 'REQUEST_TOO_LARGE' : 'INVALID_JSON', message: 'بيانات قرار الموافقة غير صالحة.' });
            return;
          }
          if (!agentRoutes || typeof agentRoutes.decideApproval !== 'function') {
            sendJson(res, 503, { ok: false, code: 'APPROVAL_DECISION_UNAVAILABLE', message: 'اتخاذ قرار الموافقة غير متاح حاليًا.' });
            return;
          }
          await agentRoutes.decideApproval(req, res, approvalDecisionMatch[1], payload, ownerSession.sessionId, ownerPersistencePrincipal);
          return;
        }

        const reviewPath = requestUrl.pathname.match(/^\/owner\/executions\/([A-Za-z0-9_-]{1,200})\/review(\/resolve)?$/);
        if (reviewPath && agentRoutes?.review) {
          const action = reviewPath[2] ? 'resolve' : 'task';
          if (req.method !== (reviewPath[2] ? 'POST' : 'GET')) {
            sendJson(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED' });
            return;
          }
          if (reviewPath[2]) {
            if (!isSameOrigin(req) || !ownerAuth.verifyCsrf(ownerSession, req.headers['x-orient-csrf'])) {
              authenticationOutcome = 'csrf_rejected';
              sendJson(res, 403, { ok: false, code: 'OWNER_CSRF_REJECTED' });
              return;
            }
            const input = (await readBody(req, 8192)).trim();
            if (input && input !== '{}') {
              sendJson(res, 400, { ok: false, code: 'REVIEW_INPUT_NOT_ALLOWED' });
              return;
            }
          }
          await agentRoutes.review[action](req, res, reviewPath[1], ownerPersistencePrincipal);
          return;
        }

        const ownerResumeMatch = requestUrl.pathname.match(/^\/owner\/executions\/([A-Za-z0-9_-]{1,200})\/resume$/);
        if (req.method === 'POST' && ownerResumeMatch) {
          if (!isSameOrigin(req) || !ownerAuth.verifyCsrf(ownerSession, req.headers['x-orient-csrf'])) {
            authenticationOutcome = 'csrf_rejected';
            sendJson(res, 403, { ok: false, code: 'OWNER_CSRF_REJECTED', message: 'تم رفض الطلب لأسباب أمنية.' });
            return;
          }
          if (!agentRoutes || typeof agentRoutes.resume !== 'function') {
            sendJson(res, 503, { ok: false, code: 'EXECUTION_RESUME_UNAVAILABLE', message: 'استئناف التنفيذ غير متاح.' });
            return;
          }
          const rawBody = await readBody(req, 8192);
          let payload;
          try { payload = JSON.parse(rawBody || '{}'); } catch (_) {
            sendJson(res, 400, { ok: false, code: 'INVALID_JSON', message: 'صيغة الطلب غير صحيحة.' });
            return;
          }
          const approvalId = payload?.approval?.approvalId;
          if (typeof approvalId !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(approvalId)) {
            sendJson(res, 400, { ok: false, code: 'APPROVAL_ID_REQUIRED', message: 'معرّف الموافقة غير صالح.' });
            return;
          }
          await agentRoutes.resume(
            req,
            res,
            ownerResumeMatch[1],
            { approval: { approvalId } },
            { sessionId: ownerSession.sessionId },
            ownerPersistencePrincipal
          );
          return;
        }

        const ownerCancelMatch = requestUrl.pathname.match(/^\/owner\/executions\/([A-Za-z0-9_-]{1,200})\/cancel$/);
        if (req.method === 'POST' && ownerCancelMatch) {
          if (!isSameOrigin(req) || !ownerAuth.verifyCsrf(ownerSession, req.headers['x-orient-csrf'])) {
            authenticationOutcome = 'csrf_rejected';
            sendJson(res, 403, { ok: false, code: 'OWNER_CSRF_REJECTED', message: 'تم رفض الطلب لأسباب أمنية.' });
            return;
          }
          if (!agentRoutes || typeof agentRoutes.cancel !== 'function') {
            sendJson(res, 503, { ok: false, code: 'EXECUTION_CANCEL_UNAVAILABLE', message: 'إلغاء التنفيذ غير متاح.' });
            return;
          }
          const rawBody = await readBody(req, 8192);
          let payload;
          try { payload = JSON.parse(rawBody || '{}'); } catch (_) {
            sendJson(res, 400, { ok: false, code: 'INVALID_JSON', message: 'صيغة الطلب غير صحيحة.' });
            return;
          }
          await agentRoutes.cancel(req, res, ownerCancelMatch[1], { reason: 'owner_rejected', ...payload }, ownerPersistencePrincipal);
          return;
        }

        if (req.method === 'POST' && requestUrl.pathname === '/owner/logout') {
          if (!isSameOrigin(req) || !ownerAuth.verifyCsrf(ownerSession, req.headers['x-orient-csrf'])) {
            authenticationOutcome = 'csrf_rejected';
            sendJson(res, 403, { ok: false, code: 'OWNER_CSRF_REJECTED', message: 'تم رفض الطلب لأسباب أمنية.' });
            return;
          }
          ownerAuth.logout(ownerCookie);
          let attachmentCleanupFailed = false;
          if (ownerAttachmentStore) {
            try { ownerAttachmentStore.prune(); }
            catch (_) { attachmentCleanupFailed = true; }
          }
          sendJson(res, attachmentCleanupFailed ? 503 : 200, attachmentCleanupFailed
            ? { ok: false, code: 'ATTACHMENT_STORAGE_UNAVAILABLE', message: 'Session revoked; staged attachment cleanup could not be confirmed.' }
            : { ok: true }, {
            'Set-Cookie': 'orient_owner_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0' + (req.socket?.encrypted ? '; Secure' : '')
          });
          return;
        }

        sendJson(res, 404, { ok: false, code: 'OWNER_ROUTE_NOT_FOUND', message: 'المسار غير موجود.' });
        return;
      }

      const v1TaskPrefix = '/api/v1/tasks/';
      const v1TaskId = requestUrl.pathname.startsWith(v1TaskPrefix)
        ? requestUrl.pathname.slice(v1TaskPrefix.length)
        : '';
      const v1TaskMatch = v1TaskId && /^[A-Za-z0-9_-]{1,200}$/.test(v1TaskId)
        ? [requestUrl.pathname, v1TaskId]
        : null;
      const v1TaskEventsSuffix = '/events';
      const v1TaskEventsId = v1TaskId.endsWith(v1TaskEventsSuffix)
        ? v1TaskId.slice(0, -v1TaskEventsSuffix.length)
        : '';
      const v1TaskEventsMatch = v1TaskEventsId && /^[A-Za-z0-9_-]{1,200}$/.test(v1TaskEventsId)
        ? v1TaskEventsId
        : null;
      const isTaskList = req.method === 'GET' && requestUrl.pathname === '/api/v1/tasks';
      const isTaskRead = req.method === 'GET' && (isTaskList || v1TaskMatch || v1TaskEventsMatch);
      const callerTaskPrincipal = callerScopedTaskReads && isTaskRead ? userPersistencePrincipal : null;
      const taskReadPrincipal = ownerPersistencePrincipal || callerTaskPrincipal;

      // In the production composition, the owner session protects every operational
      // page and API. The standalone server tests may omit ownerAuth deliberately.
      if (ownerAuth) {
        if (!ownerAuth.enabled) {
          sendJson(res, 503, { ok: false, code: 'OWNER_AUTH_NOT_CONFIGURED', message: 'لم يتم إعداد مصادقة المالك.' });
          return;
        }
        if (!ownerSession && !callerTaskPrincipal) {
          authenticationOutcome = 'unauthenticated';
          sendJson(res, 401, { ok: false, code: 'OWNER_AUTH_REQUIRED', message: 'يلزم تسجيل دخول المالك.' }, {
            'Set-Cookie': 'orient_owner_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0' + (req.socket?.encrypted ? '; Secure' : '')
          });
          return;
        }
        if (ownerSession && typeof ownerAuth.status === 'function' && ownerAuth.status().passwordChangeRequired) {
          authenticationOutcome = 'owner_password_change_required';
          sendJson(res, 403, { ok: false, code: 'OWNER_PASSWORD_CHANGE_REQUIRED', message: 'يجب تغيير كلمة مرور المالك قبل تنفيذ أي عملية.' });
          return;
        }
        if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !isSameOrigin(req)) {
          authenticationOutcome = 'csrf_rejected';
          sendJson(res, 403, { ok: false, code: 'OWNER_ORIGIN_REJECTED', message: 'تم رفض مصدر الطلب.' });
          return;
        }
        authenticationOutcome = 'authenticated';
      }

      let memoryMutationBody;
      const pathname = requestUrl.pathname;
      if (req.method === 'POST' &&
          (RUNTIME_MUTATIONS.has(pathname) || /^\/executions\/[^/]+\/(cancel|resume)$/.test(pathname))) {
        if (!ownerAuth?.enabled || !ownerSession) {
          sendJson(res, 401, { ok: false, code: 'OWNER_AUTH_REQUIRED', message: 'يلزم تسجيل دخول المالك.' });
          return;
        }
        let csrfToken = req.headers['x-orient-csrf'];
        if (MEMORY_MUTATIONS.has(pathname) && csrfToken === undefined &&
            /^application\/x-www-form-urlencoded(?:\s*;|$)/i.test(req.headers['content-type'] || '')) {
          memoryMutationBody = await readBody(req, 64 * 1024);
          const formTokens = new URLSearchParams(memoryMutationBody).getAll('_csrf');
          if (formTokens.length === 1) csrfToken = formTokens[0];
        }
        if (!ownerAuth.verifyCsrf(ownerSession, csrfToken)) {
          authenticationOutcome = 'csrf_rejected';
          sendJson(res, 403, { ok: false, code: 'OWNER_CSRF_REJECTED', message: 'تم رفض الطلب لأسباب أمنية.' });
          return;
        }
      }

      if (req.method === 'POST' && requestUrl.pathname === '/api/v1/tasks') {
        const rawBody = await readBody(req, 8192);
        await agentRoutes.createTask(req, res, rawBody, {
          sessionId: ownerSession.sessionId
        }, ownerPersistencePrincipal);
        return;
      }

      if (isTaskList) {
        await agentRoutes.tasks(req, res, taskReadPrincipal);
        return;
      }

      if (req.method === 'GET' && v1TaskEventsMatch) {
        await agentRoutes.taskEvents(req, res, v1TaskEventsMatch, taskReadPrincipal);
        return;
      }

      if (req.method === 'GET' && v1TaskMatch) {
        await agentRoutes.task(req, res, v1TaskMatch[1], taskReadPrincipal);
        return;
      }

      if (
        req.method === 'GET' &&
        requestUrl.pathname === '/command-scene.js'
      ) {
        res.writeHead(200, {
          'Content-Type': 'application/javascript; charset=utf-8',
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'no-store',
          'Content-Security-Policy': "default-src 'none'; script-src 'self'; base-uri 'none'"
        });
        res.end(require('fs').readFileSync(require('path').join(__dirname, 'command-scene.js'), 'utf8'));
        return;
      }

      if (
        req.method === 'GET' &&
        requestUrl.pathname === '/dashboard'
      ) {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'no-store',
          'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'",
          'Referrer-Policy': 'no-referrer'
        });
        res.end(require('fs').readFileSync(require('path').join(__dirname, 'dashboard.html'), 'utf8'));
        return;
      }
      if (
        req.method === 'GET' &&
        (requestUrl.pathname === '/memory' || (requestUrl.pathname === '/' && !websiteHandler))
      ) {
        memoryRoutes.home(req, res, requestUrl, { csrfToken: ownerSession?.csrfToken });
        return;
      }

      if (
        req.method === 'POST' &&
        requestUrl.pathname === '/memory/add'
      ) {
        const body = memoryMutationBody ?? await readBody(req);
        memoryRoutes.add(req, res, body);
        return;
      }

      if (
        req.method === 'POST' &&
        requestUrl.pathname === '/memory/delete'
      ) {
        const body = memoryMutationBody ?? await readBody(req);
        memoryRoutes.delete(req, res, body);
        return;
      }

      const executionEventsMatch =
        requestUrl.pathname.match(/^\/executions\/([^/]+)\/events$/);

      if (
        req.method === 'GET' &&
        executionEventsMatch
      ) {
        await agentRoutes.events(
          req,
          res,
          decodeURIComponent(executionEventsMatch[1]),
          ownerPersistencePrincipal
        );
        return;
      }

      if (
        req.method === 'GET' &&
        requestUrl.pathname === '/executions'
      ) {
        await agentRoutes.executions(req, res, ownerPersistencePrincipal);
        return;
      }

      if (
        req.method === 'GET' &&
        requestUrl.pathname === '/approvals/pending'
      ) {
        await agentRoutes.pendingApprovals(req, res, ownerPersistencePrincipal);
        return;
      }

      const executionStatusMatch =
        requestUrl.pathname.match(/^\/executions\/([^/]+)$/);

      if (
        req.method === 'GET' &&
        executionStatusMatch
      ) {
        await agentRoutes.status(
          req,
          res,
          decodeURIComponent(executionStatusMatch[1]),
          ownerPersistencePrincipal
        );
        return;
      }

      const executionApprovalsMatch =
        requestUrl.pathname.match(/^\/executions\/([^/]+)\/approvals$/);

      if (
        req.method === 'GET' &&
        executionApprovalsMatch
      ) {
        await agentRoutes.approvals(
          req,
          res,
          decodeURIComponent(executionApprovalsMatch[1]),
          ownerPersistencePrincipal
        );
        return;
      }

      const executionCancelMatch =
        requestUrl.pathname.match(/^\/executions\/([^/]+)\/cancel$/);

      if (
        req.method === 'POST' &&
        executionCancelMatch
      ) {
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

      const executionResumeMatch =
        requestUrl.pathname.match(/^\/executions\/([^/]+)\/resume$/);

      if (
        req.method === 'POST' &&
        executionResumeMatch
      ) {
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

      if (
        req.method === 'POST' &&
        requestUrl.pathname === '/agent'
      ) {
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

      res.writeHead(404, {
        'Content-Type': 'text/plain; charset=utf-8'
      });

      res.end('Not found');
    } catch (error) {
      if (res.headersSent) {
        res.destroy();
        return;
      }

      if (browserRuntimePath) {
        logger.error('Browser Runtime request failed', { code: 'BROWSER_GATEWAY_REQUEST_FAILED' });
      } else {
        logger.error(error.message, {
          code: error.code,
          statusCode: error.statusCode
        });
      }

      if (req.method === 'POST' && requestUrl.pathname === '/api/v1/tasks' &&
          error instanceof AppError && error.statusCode === 422 && error.code === 'TASK_GOAL_UNSUPPORTED') {
        sendJson(res, 422, {
          ok: false,
          code: 'TASK_GOAL_UNSUPPORTED',
          message: 'No available tool can handle this task with the current settings. Try “audit this project” for a read-only project check.'
        }, { 'X-ORIENT-API-Version': 'v1' });
        return;
      }

      if (agentRoutes?.review && error instanceof AppError && error.confirmation === 'STATUS_UNCONFIRMED') {
        sendJson(res, 503, { ok: false, code: 'PROJECT_EXECUTION_STATUS_UNCONFIRMED', retryable: false,
          message: 'The project outcome could not be confirmed. Do not retry.' }, { 'X-ORIENT-API-Version': 'v2' });
        return;
      }

      const statusCode =
        error instanceof AppError
          ? error.statusCode
          : 500;

      const message =
        error instanceof AppError
          ? error.message
          : 'Internal server error';

      res.writeHead(statusCode, {
        'Content-Type': 'text/plain; charset=utf-8',
        'X-Content-Type-Options': 'nosniff'
      });

      res.end(message);
    }
  });
}

module.exports = createServer;
