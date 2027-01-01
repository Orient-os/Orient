const { readBody, sendJson } = require('../request-context');

async function handle(ctx, req, res, requestUrl) {
  const { ownerAuth, ownerCookie, isSameOrigin, agentRoutes, ownerSession, activityAudit, ownerPersistencePrincipal, ownerAttachmentStore, providerRoutes, ownerChatStore, ownerChatHistoryResolver, ownerProfile, ownerMetrics, actionAudit, accessAudit, projectOwnerMetrics, logger, randomUUID, OWNER_PASSWORD_POLICY_MESSAGE } = ctx;
  if (!ownerAuth || !ownerAuth.enabled) {
    sendJson(res, 503, { ok: false, code: 'OWNER_AUTH_NOT_CONFIGURED', message: 'لم يتم إعداد مصادقة المالك.' });
    return;
  }
  if (!ownerSession) {
    ctx.authenticationOutcome = 'unauthenticated';
    sendJson(res, 401, { ok: false, code: 'OWNER_AUTH_REQUIRED', message: 'يلزم تسجيل دخول المالك.' }, {
      'Set-Cookie': 'orient_owner_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0' + (req.socket?.encrypted ? '; Secure' : '')
    });
    return;
  }
  ctx.authenticationOutcome = 'authenticated';

  if (req.method === 'GET' && requestUrl.pathname === '/owner/session') {
    sendJson(res, 200, {
      ok: true, csrfToken: ownerSession.csrfToken, expiresAt: ownerSession.expiresAt,
      passwordChangeRequired: typeof ownerAuth.status === 'function' && ownerAuth.status().passwordChangeRequired
    });
    return;
  }

  if (req.method === 'POST' && requestUrl.pathname === '/owner/password') {
    if (!isSameOrigin(req) || !ownerAuth.verifyCsrf(ownerSession, req.headers['x-orient-csrf'])) {
      ctx.authenticationOutcome = 'csrf_rejected';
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
      ctx.authenticationOutcome = 'csrf_rejected';
      sendJson(res, 403, { ok: false, code: 'OWNER_CSRF_REJECTED', message: 'تم رفض الطلب لأسباب أمنية.' });
      return;
    }
    await require('./owner-attachment-intake.routes').handleOwnerAttachmentIntake(req, res, {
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
      ctx.authenticationOutcome = 'csrf_rejected';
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
      ctx.authenticationOutcome = 'csrf_rejected';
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
      ctx.authenticationOutcome = 'csrf_rejected';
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
      ctx.authenticationOutcome = 'csrf_rejected';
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
        ctx.authenticationOutcome = 'csrf_rejected';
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
      ctx.authenticationOutcome = 'csrf_rejected';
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
      ctx.authenticationOutcome = 'csrf_rejected';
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
      ctx.authenticationOutcome = 'csrf_rejected';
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

module.exports = { handle };
