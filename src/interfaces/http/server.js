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

const { readBody, parseCookies, sendJson } = require('./request-context');
const personalRoutes = require('./routes/personal.routes');
const browserRuntimeRoutes = require('./routes/browser-runtime.routes');
const ownerPagesRoutes = require('./routes/owner-pages.routes');
const ownerApiRoutes = require('./routes/owner-api.routes');
const tasksRoutes = require('./routes/tasks.routes');
const runtimeApiRoutes = require('./routes/runtime-api.routes');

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
      const ctx = {
        answerRoutes, userChatLifecycle, validateLocalRuntimeRequest, validateBrowserRuntimeRequest, rejectBrowserPolicy,
        browserRuntimeGateway, ownerAuth, userSessionResolver, timingSafeEqual, createPersistencePrincipal,
        tenantId, ownerId, recordBrowserAction, browserRuntimePreflight, browserRuntimeVersion,
        callerScopedTaskReads, isSameOrigin, userChatSessionTag, validTaskRead, taskAdmission,
        agentRoutes, activityAudit, recordAuthenticationActivity, ownerAttachmentStore, providerRoutes,
        ownerChatStore, ownerChatHistoryResolver, ownerProfile, ownerMetrics, actionAudit,
        accessAudit, projectOwnerMetrics, logger, randomUUID, OWNER_PASSWORD_POLICY_MESSAGE,
        memoryRoutes,
        httpDirectory: __dirname,
        get authenticationOutcome() { return authenticationOutcome; },
        set authenticationOutcome(value) { authenticationOutcome = value; },
        get ownerCookie() { return ownerCookie; },
        get userPersistencePrincipal() { return userPersistencePrincipal; },
        get ownerSession() { return ownerSession; },
        get ownerPersistencePrincipal() { return ownerPersistencePrincipal; },
        get taskReadPrincipal() { return taskReadPrincipal; },
        get v1TaskEventsMatch() { return v1TaskEventsMatch; },
        get v1TaskMatch() { return v1TaskMatch; },
        get memoryMutationBody() { return memoryMutationBody; },
        get executionEventsMatch() { return executionEventsMatch; },
        get executionStatusMatch() { return executionStatusMatch; },
        get executionApprovalsMatch() { return executionApprovalsMatch; },
        get executionCancelMatch() { return executionCancelMatch; },
        get executionResumeMatch() { return executionResumeMatch; },
      };
      if (answerRoutes && typeof personalDraft === 'function' && req.method === 'GET' && req.url === '/') {
        personalRoutes.redirectAssistant(ctx, req, res, requestUrl);
        return;
      }
      if (answerRoutes && typeof personalDraft === 'function' &&
          (requestUrl.pathname === '/assistant' || requestUrl.pathname.startsWith('/assistant/'))) {
        personalRoutes.serveAssistant(ctx, req, res, requestUrl);
        return;
      }
      if(answerChatNamespace){
        await personalRoutes.handleChat(ctx, req, res, requestUrl);
        return;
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
        await browserRuntimeRoutes.pairingPage(ctx, req, res, requestUrl);
        return;
      }

      if (requestUrl.pathname.startsWith('/browser-runtime/local/')) {
        await browserRuntimeRoutes.localApi(ctx, req, res, requestUrl);
        return;
      }

      if (browserRuntimeApiPath) {
        await browserRuntimeRoutes.publicApi(ctx, req, res, requestUrl);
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
        ownerPagesRoutes.dashboardPage(ctx, req, res, requestUrl);
        return;
      }

      if (req.method === 'GET' && requestUrl.pathname === '/owner-dashboard.js') {
        ownerPagesRoutes.dashboardScript(ctx, req, res, requestUrl);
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
        await ownerPagesRoutes.userChat(ctx, req, res, requestUrl);
        return;
      }

      if (req.method === 'GET' &&
          (requestUrl.pathname === '/workbench' || requestUrl.pathname === '/workbench.js' || requestUrl.pathname === '/chat' || requestUrl.pathname === '/chat.js')) {
        ownerPagesRoutes.workbench(ctx, req, res, requestUrl);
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
        await ownerPagesRoutes.login(ctx, req, res, requestUrl);
        return;
      }

      if (requestUrl.pathname.startsWith('/owner/')) {
        await ownerApiRoutes.handle(ctx, req, res, requestUrl);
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
        await tasksRoutes.createTask(ctx, req, res, requestUrl);
        return;
      }

      if (isTaskList) {
        await tasksRoutes.listTasks(ctx, req, res, requestUrl);
        return;
      }

      if (req.method === 'GET' && v1TaskEventsMatch) {
        await tasksRoutes.taskEvents(ctx, req, res, requestUrl);
        return;
      }

      if (req.method === 'GET' && v1TaskMatch) {
        await tasksRoutes.task(ctx, req, res, requestUrl);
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
        runtimeApiRoutes.dashboard(ctx, req, res, requestUrl);
        return;
      }
      if (
        req.method === 'GET' &&
        (requestUrl.pathname === '/memory' || (requestUrl.pathname === '/' && !websiteHandler))
      ) {
        runtimeApiRoutes.memoryHome(ctx, req, res, requestUrl);
        return;
      }

      if (
        req.method === 'POST' &&
        requestUrl.pathname === '/memory/add'
      ) {
        await runtimeApiRoutes.memoryAdd(ctx, req, res, requestUrl);
        return;
      }

      if (
        req.method === 'POST' &&
        requestUrl.pathname === '/memory/delete'
      ) {
        await runtimeApiRoutes.memoryDelete(ctx, req, res, requestUrl);
        return;
      }

      const executionEventsMatch =
        requestUrl.pathname.match(/^\/executions\/([^/]+)\/events$/);

      if (
        req.method === 'GET' &&
        executionEventsMatch
      ) {
        await runtimeApiRoutes.events(ctx, req, res, requestUrl);
        return;
      }

      if (
        req.method === 'GET' &&
        requestUrl.pathname === '/executions'
      ) {
        await runtimeApiRoutes.executions(ctx, req, res, requestUrl);
        return;
      }

      if (
        req.method === 'GET' &&
        requestUrl.pathname === '/approvals/pending'
      ) {
        await runtimeApiRoutes.pendingApprovals(ctx, req, res, requestUrl);
        return;
      }

      const executionStatusMatch =
        requestUrl.pathname.match(/^\/executions\/([^/]+)$/);

      if (
        req.method === 'GET' &&
        executionStatusMatch
      ) {
        await runtimeApiRoutes.status(ctx, req, res, requestUrl);
        return;
      }

      const executionApprovalsMatch =
        requestUrl.pathname.match(/^\/executions\/([^/]+)\/approvals$/);

      if (
        req.method === 'GET' &&
        executionApprovalsMatch
      ) {
        await runtimeApiRoutes.approvals(ctx, req, res, requestUrl);
        return;
      }

      const executionCancelMatch =
        requestUrl.pathname.match(/^\/executions\/([^/]+)\/cancel$/);

      if (
        req.method === 'POST' &&
        executionCancelMatch
      ) {
        await runtimeApiRoutes.cancel(ctx, req, res, requestUrl);
        return;
      }

      const executionResumeMatch =
        requestUrl.pathname.match(/^\/executions\/([^/]+)\/resume$/);

      if (
        req.method === 'POST' &&
        executionResumeMatch
      ) {
        await runtimeApiRoutes.resume(ctx, req, res, requestUrl);
        return;
      }

      if (
        req.method === 'POST' &&
        requestUrl.pathname === '/agent'
      ) {
        await runtimeApiRoutes.execute(ctx, req, res, requestUrl);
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
