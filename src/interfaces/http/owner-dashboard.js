'use strict';

(() => {
  const loginCard = document.getElementById('login-card');
  const consolePanel = document.getElementById('console');
  const loginForm = document.getElementById('login-form');
  const loginStatus = document.getElementById('login-status');
  const auditStatus = document.getElementById('audit-status');
  const auditRows = document.getElementById('audit-rows');
  const approvalStatus = document.getElementById('approval-status');
  const approvalItems = document.getElementById('approval-items');
  const metricsStatus = document.getElementById('metrics-status');
  const metricsSummary = document.getElementById('metrics-summary');
  const metricsWindows = document.getElementById('metrics-windows');
  const metricsUpdated = document.getElementById('metrics-updated');
  let csrfToken = null;
  let refreshTimer = null;
  const terminalApprovals = new Set();
  const unconfirmedMessage = 'تعذّر التحقق من نتيجة التغيير؛ لا تكرّر الطلب. راجع حالة التنفيذ للقراءة فقط.';
  const unconfirmedStorage = 'orient.approvals.unconfirmed.v1';
  const unconfirmedApprovals = new Map();
  function readUnconfirmed() {
    try {
      const entries = JSON.parse(sessionStorage.getItem(unconfirmedStorage) || '[]');
      if (Array.isArray(entries)) for (const pair of entries) {
        if (Array.isArray(pair) && pair.length === 2 && pair.every(id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(id))) unconfirmedApprovals.set(pair[0], pair[1]);
      }
    } catch (_) {}
  }
  function blockApproval(approvalId, executionId) {
    readUnconfirmed();
    unconfirmedApprovals.set(approvalId, executionId);
    try { sessionStorage.setItem(unconfirmedStorage, JSON.stringify([...unconfirmedApprovals])); } catch (_) {}
  }
  function isBlocked(approvalId, executionId) { readUnconfirmed(); return unconfirmedApprovals.has(approvalId) || [...unconfirmedApprovals.values()].includes(executionId); }


  function projectFailure(task) {
    if (task?.status === 'needs_review') {
      return task.review?.reason === 'reconciliation_conflict'
        ? 'تعارض في أدلة التنفيذ. راجع الحالة قبل أي إجراء جديد.'
        : 'النتيجة غير مؤكدة. لن يعيد أورينت التنفيذ تلقائيًا. راجع النتيجة قبل تكرار الطلب.';
    }
    if (task?.status !== 'failed') return null;
    const outcome = task.projectOutcome;
    if (outcome?.kind === 'rolled_back') {
      const ref = typeof outcome.receiptRef === 'string' && /^[a-f0-9]{64}$/.test(outcome.receiptRef)
        ? ' · مرجع الإيصال: ' + outcome.receiptRef : '';
      return 'فشل التنفيذ وأُعيدت الملفات؛ لا تكرّر الطلب.' + ref;
    }
    if (outcome?.kind === 'unknown') return 'تعذّر التحقق من نتيجة التغيير؛ لا تكرّر الطلب.';
    return null;
  }

  function typedProjectFailure(payload, status) {
    if (status !== 409 || payload.ok !== false || payload.retryable !== false) return null;
    const task = payload.task;
    if ((task?.status === 'needs_review' && task.review?.retryable === false &&
         ((payload.code === 'PROJECT_EXECUTION_OUTCOME_UNKNOWN' && task.review.reason === 'outcome_unknown') ||
          (payload.code === 'PROJECT_EXECUTION_RECONCILIATION_CONFLICT' && task.review.reason === 'reconciliation_conflict'))) ||
        (payload.code === 'PROJECT_EXECUTION_ROLLED_BACK' && task?.projectOutcome?.kind === 'rolled_back') ||
        (payload.code === 'PROJECT_EXECUTION_OUTCOME_UNKNOWN' && task?.projectOutcome?.kind === 'unknown')) {
      const message = projectFailure(task);
      if (message && typeof task.id === 'string') return { id: task.id, message };
    }
    return null;
  }

  function setLoggedIn(value) {
    loginCard.classList.toggle('hidden', value);
    consolePanel.classList.toggle('hidden', !value);
    if (value && refreshTimer === null) refreshTimer = setInterval(() => {
      void loadMetrics();
      void loadAudit();
    }, 30000);
    if (!value && refreshTimer !== null) {
      clearInterval(refreshTimer);
      refreshTimer = null;
    }
  }

  function textCell(value) {
    const cell = document.createElement('td');
    cell.textContent = value == null ? '' : String(value);
    return cell;
  }

  async function request(path, options = {}) {
    const headers = { Accept: 'application/json', ...(options.headers || {}) };
    if (options.body) headers['Content-Type'] = 'application/json';
    if (csrfToken && options.method && options.method !== 'GET') headers['X-ORIENT-CSRF'] = csrfToken;
    const response = await fetch(path, {
      credentials: 'same-origin',
      cache: 'no-store',
      ...options,
      headers
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(payload.message || 'تعذر إكمال الطلب');
      error.status = response.status;
      error.code = payload.code;
      error.unconfirmed = response.status === 503 && payload.ok === false && payload.code === 'PROJECT_EXECUTION_STATUS_UNCONFIRMED' && payload.retryable === false;
      error.projectFailure = typedProjectFailure(payload, response.status);
      throw error;
    }
    return payload;
  }

  async function loadAudit() {
    auditStatus.textContent = 'جارٍ تحميل السجل…';
    auditRows.replaceChildren();
    try {
      const result = await request('/owner/audit', { method: 'GET' });
      for (const event of result.events || []) {
        const row = document.createElement('tr');
        row.append(
          textCell(event.timestamp),
          textCell(event.sourceIp),
          textCell(event.route),
          textCell(event.method),
          textCell(event.statusCode),
          textCell(event.authenticationOutcome),
          textCell(event.durationMs + ' ms')
        );
        auditRows.append(row);
      }
      auditStatus.textContent = (result.events || []).length
        ? 'تم تحميل أحدث الأحداث.'
        : 'لا توجد أحداث مسجلة بعد.';
    } catch (error) {
      if (error.status === 401) {
        csrfToken = null;
        setLoggedIn(false);
      }
      auditStatus.textContent = error.message;
    }
  }

  async function loadActionAudit() {
    const status = document.getElementById('action-audit-status');
    const rows = document.getElementById('action-audit-rows');
    if (!status || !rows) return;
    status.textContent = 'جارٍ تحميل سجل الأفعال…';
    rows.replaceChildren();
    const labels = {
      'action.started': 'بدأ الإجراء', 'action.succeeded': 'نجح الإجراء',
      'action.failed': 'فشل الإجراء', 'action.denied': 'رُفض الإجراء',
      'data.deletion.started': 'بدأ حذف البيانات', 'data.deletion.completed': 'اكتمل حذف البيانات',
      'data.deletion.aborted': 'أُلغي حذف البيانات المعلّق',
      'persistence.identity-conflict': 'استُبعد سجل بسبب تعارض الهوية',
      'approval.requested': 'طُلبت الموافقة', 'approval.granted': 'تمت الموافقة',
      'approval.denied': 'رُفضت الموافقة', 'approval.expired': 'انتهت الموافقة'
    };
    try {
      const { events } = await request('/owner/action-audit');
      for (const event of events) {
        const row = document.createElement('tr');
        const identityConflict = event.type === 'persistence.identity-conflict';
        const recordType = { execution: 'تنفيذ', event: 'حدث' }[event.recordType];
        row.append(textCell(event.sequence), textCell(event.timestamp),
          textCell(labels[event.type]), textCell(identityConflict ? recordType : event.tool),
          textCell(identityConflict ? event.recordId : event.step));
        rows.append(row);
      }
      status.textContent = events.length ? '' : 'لا توجد أفعال مسجلة بعد.';
    } catch (error) {
      status.textContent = error.message;
    }
  }

  async function loadMetrics() {
    metricsStatus.textContent = 'جارٍ تحديث المقاييس…';
    metricsSummary.replaceChildren();
    try {
      const result = await request('/owner/metrics', { method: 'GET' });
      const summary = result.summary;
      const cards = [
        ['إجمالي الحسابات · الآن', summary.registeredAccounts],
        ['حسابات جديدة · 7 أيام', summary.newAccountsLast7Days],
        ['حسابات معطلة · الآن', summary.disabledAccounts],
        ['تسجيلات دخول ناجحة · 24 ساعة', summary.successfulLogins],
        ['محاولات دخول فاشلة · 24 ساعة', summary.failedLogins],
        ['أخطاء السيرفر · 24 ساعة', summary.serverErrors]
      ];
      for (const [label, value] of cards) {
        const card = document.createElement('article');
        card.className = 'metric-card';
        const number = document.createElement('strong');
        number.textContent = String(value);
        const caption = document.createElement('span');
        caption.textContent = label;
        card.append(number, caption);
        metricsSummary.append(card);
      }
      const windows = result.windows;
      metricsWindows.textContent = 'حالة الحسابات حتى ' + windows.accountState.asOf +
        ' · الحسابات الجديدة: ' + windows.newAccounts.since + ' — ' + windows.newAccounts.until +
        ' · نشاط المصادقة: ' + windows.authentication.since + ' — ' + windows.authentication.until +
        ' · أخطاء السيرفر: ' + windows.serverErrors.since + ' — ' + windows.serverErrors.until;
      metricsUpdated.textContent = 'آخر تحديث: ' + new Date(result.generatedAt).toLocaleString('ar-EG');
      metricsStatus.textContent = 'تم تحديث مقاييس الحسابات ونشاط السيرفر.';
    } catch (error) {
      metricsStatus.textContent = 'تعذر تحميل المقاييس. أعد المحاولة لاحقًا.';
      if (error.status === 401) {
        csrfToken = null;
        setLoggedIn(false);
      }
    }
  }

  async function loadApprovals() {
    approvalStatus.textContent = 'جارٍ تحميل الموافقات…';
    approvalItems.replaceChildren();
    try {
      const result = await request('/owner/approvals?limit=50', { method: 'GET' });
      const approvals = Array.isArray(result)
        ? result
        : Array.isArray(result.approvals)
          ? result.approvals
          : Array.isArray(result.items)
            ? result.items
            : [];

      for (const approval of approvals) {
        const card = document.createElement('article');
        card.className = 'card';
        const heading = document.createElement('h3');
        heading.textContent = 'موافقة مطلوبة · ' + String(approval.tool || 'أداة غير معروفة');
        const details = document.createElement('p');
        details.className = 'muted';
        details.textContent = [
          'الصلاحية: ' + String(approval.capability || 'غير محددة'),
          'التنفيذ: ' + String(approval.executionId || ''),
          'الخطوة: ' + String(approval.step || ''),
          'تنتهي: ' + String(approval.expiresAt || '')
        ].join(' · ');
        card.append(heading, details);
        const summary = approval.summary;
        if (summary && summary.kind === 'file_change') {
          const reviewNotice = document.createElement('p');
          reviewNotice.className = 'muted';
          reviewNotice.textContent = typeof summary.reviewNotice === 'string' && summary.reviewNotice
            ? summary.reviewNotice
            : 'بصمة الملف الحالي لا تمنع الكتابة المتزامنة؛ لا توجد حماية بقفل عابر للعمليات حتى الآن.';
          card.append(reviewNotice);
        }
        let canApprove = Boolean(summary && summary.kind === 'file_change' && Array.isArray(summary.changes) &&
          summary.changes.length > 0 && summary.changes.length === summary.changeCount);
        if (summary && summary.kind === 'file_change' && Array.isArray(summary.changes)) {
          for (const change of summary.changes) {
            const changeCard = document.createElement('section');
            changeCard.className = 'approval-change';
            const changeTitle = document.createElement('h4');
            changeTitle.textContent = String(change.action || 'invalid') + ' · ' + String(change.path || '(مسار غير محدد)');
            const hashes = document.createElement('p');
            hashes.className = 'muted';
            hashes.textContent = 'الحجم: ' + String(change.contentBytes || 0) + ' بايت · SHA-256 للمحتوى المقترح: ' + String(change.proposedContentSha256 || 'غير متاح') +
              (change.action === 'update' ? ' · SHA-256 المتوقع للملف الحالي: ' + String(change.expectedContentSha256 || 'غير متاح') : '');
            const contentDetails = document.createElement('details');
            const contentSummary = document.createElement('summary');
            contentSummary.textContent = 'مراجعة المحتوى المقترح كاملًا';
            const preview = document.createElement('pre');
            preview.className = 'code-preview';
            preview.textContent = String(change.proposedContent || '');
            contentDetails.append(contentSummary, preview);
            changeCard.append(changeTitle, hashes, contentDetails);
            if (change.contentTruncated || !change.path || !['create', 'update'].includes(change.action) || !change.proposedContentSha256 || change.contentHashValid !== true || (change.action === 'update' && (typeof change.expectedContentSha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(change.expectedContentSha256)))) {
              canApprove = false;
              const warning = document.createElement('p');
              warning.className = 'muted';
              warning.textContent = 'المراجعة غير مكتملة؛ لا يمكن الموافقة على هذا التغيير من لوحة المالك.';
              changeCard.append(warning);
            }
            card.append(changeCard);
          }
        } else {
          canApprove = false;
          const warning = document.createElement('p');
          warning.className = 'muted';
          warning.textContent = 'لا توجد تفاصيل مراجعة كافية لهذا الإجراء. لا توافق عليه من هذه الواجهة؛ يمكنك إلغاء التنفيذ.';
          card.append(warning);
        }

        const actions = document.createElement('div');
        actions.className = 'row';
        const approve = document.createElement('button');
        approve.className = 'btn';
        approve.type = 'button';
        approve.textContent = 'موافقة واستئناف';
        const terminalApproval = (terminalApprovals.has(approval.approvalId) || isBlocked(approval.approvalId, approval.executionId));
        approve.disabled = !canApprove || terminalApproval;
        const cancel = document.createElement('button');
        cancel.className = 'btn secondary';
        cancel.type = 'button';
        cancel.textContent = 'رفض وإلغاء التنفيذ';
        cancel.disabled = terminalApproval;

        approve.addEventListener('click', async () => {
          if ((terminalApprovals.has(approval.approvalId) || isBlocked(approval.approvalId, approval.executionId))) return;
          const changePaths = Array.isArray(approval.summary?.changes)
            ? approval.summary.changes.map(change => String(change.action || '') + ' ' + String(change.path || '')).join('\n')
            : '';
          const summaryText = 'الأداة: ' + String(approval.tool || '') +
            '\nالصلاحية: ' + String(approval.capability || '') +
            '\nالتنفيذ: ' + String(approval.executionId || '') +
            '\nالتغييرات:\n' + changePaths +
            '\nهل راجعت المحتوى المقترح وتوافق على استئناف التنفيذ؟';
          if (!window.confirm(summaryText)) return;
          approve.disabled = true;
          cancel.disabled = true;
          approvalStatus.textContent = 'جارٍ إرسال الموافقة…';
          try {
            const { approvalId, executionId } = approval;
            if (!approvalId || !executionId) throw new Error('بيانات الموافقة أو التنفيذ غير مكتملة.');
            const decisionPath = '/owner/approvals/' + encodeURIComponent(approvalId) + '/decision';
            try {
              await request(decisionPath, {
                method: 'POST', body: JSON.stringify({ executionId, decision: 'approved' })
              });
            } catch (error) {
              if (error.status !== 409 || error.code !== 'APPROVAL_DECISION_CONFLICT') throw error;
              const recorded = await request(decisionPath + '?executionId=' + encodeURIComponent(executionId), { method: 'GET' });
              if (recorded.decision === 'rejected') throw new Error('رُفضت الموافقة سابقًا. لم يتم إرسال الاستئناف.');
              if (recorded.decision !== 'approved') throw error;
            }
            const response = await request(
              '/owner/executions/' + encodeURIComponent(executionId) + '/resume',
              { method: 'POST', body: JSON.stringify({ approval: { approvalId } }) }
            );
            const failedExecution = response.execution;
            const outcomeMessage = failedExecution?.executionId === executionId ? projectFailure(failedExecution) : null;
            if (outcomeMessage) terminalApprovals.add(approvalId);
            await Promise.all([loadApprovals(), loadAudit(), loadActionAudit()]);
            approvalStatus.textContent = outcomeMessage ||
              ('تم حفظ الموافقة وإرسال الاستئناف. حالة Runtime: ' + String(response.execution?.status || response.status || 'تمت معالجة الطلب'));
          } catch (error) {
            if (error.unconfirmed) {
              blockApproval(approval.approvalId, approval.executionId);
              await Promise.all([loadApprovals(), loadAudit(), loadActionAudit()]);
              approvalStatus.textContent = unconfirmedMessage;
              try {
                const task = await request('/executions/' + encodeURIComponent(approval.executionId));
                if (task.executionId === approval.executionId && ['failed', 'completed', 'cancelled', 'needs_review'].includes(task.status)) {
                  approvalStatus.textContent = projectFailure(task) || ('حالة التنفيذ المؤكدة: ' + task.status + '؛ لا تكرّر الموافقة.');
                }
              } catch (_) {}
              return;
            }
            if (error.projectFailure?.id === approval.executionId) {
              terminalApprovals.add(approval.approvalId);
              await Promise.all([loadApprovals(), loadAudit(), loadActionAudit()]);
              approvalStatus.textContent = error.projectFailure.message;
              return;
            }
            approvalStatus.textContent = error.message;
            if (error.status === 401) {
              csrfToken = null;
              setLoggedIn(false);
            }
            approve.disabled = !canApprove;
            cancel.disabled = false;
          }
        });

        cancel.addEventListener('click', async () => {
          if ((terminalApprovals.has(approval.approvalId) || isBlocked(approval.approvalId, approval.executionId))) return;
          if (!window.confirm('سيتم إلغاء التنفيذ ' + String(approval.executionId || '') + ' بدلًا من الموافقة. هل تريد المتابعة؟')) return;
          approve.disabled = true;
          cancel.disabled = true;
          approvalStatus.textContent = 'جارٍ إلغاء التنفيذ…';
          try {
            await request(
              '/owner/executions/' + encodeURIComponent(String(approval.executionId)) + '/cancel',
              { method: 'POST', body: JSON.stringify({ reason: 'owner_rejected' }) }
            );
            approvalStatus.textContent = 'تم إرسال طلب الإلغاء.';
            await Promise.all([loadApprovals(), loadAudit(), loadActionAudit()]);
          } catch (error) {
            approvalStatus.textContent = error.message;
            if (error.status === 401) {
              csrfToken = null;
              setLoggedIn(false);
            }
            approve.disabled = !canApprove;
            cancel.disabled = false;
          }
        });

        actions.append(approve, cancel);
        card.append(actions);
        approvalItems.append(card);
      }

      approvalStatus.textContent = approvals.length
        ? 'عدد الموافقات المعلقة: ' + approvals.length
        : 'لا توجد موافقات معلقة.';
    } catch (error) {
      approvalStatus.textContent = error.message;
      if (error.status === 401) {
        csrfToken = null;
        setLoggedIn(false);
      }
    }
  }


  async function loadProviders() {
    const status = document.getElementById('provider-status');
    const items = document.getElementById('provider-items');
    status.textContent = 'جارٍ تحميل إعدادات المزودات…';
    items.replaceChildren();
    try {
      const result = await request('/owner/providers', { method: 'GET' });
      for (const provider of result.providers || []) {
        const card = document.createElement('article');
        card.className = 'approval-change';
        const heading = document.createElement('h3');
        heading.textContent = provider.providerId;
        const origin = document.createElement('p');
        origin.className = 'muted';
        origin.textContent = provider.origin;
        const state = document.createElement('p');
        state.className = 'muted';
        state.textContent = 'الموافقة: ' + (provider.consentGranted ? 'ممنوحة' : 'غير ممنوحة') +
          ' · المفتاح: ' + (provider.hasKey ? 'موجود' : 'المفتاح ناقص');
        const modelLabel = document.createElement('label');
        modelLabel.textContent = 'اسم الموديل';
        const modelInput = document.createElement('input');
        modelInput.className = 'input';
        modelInput.type = 'text';
        modelInput.maxLength = 128;
        modelInput.value = String(provider.model || '');
        modelLabel.append(modelInput);
        const actions = document.createElement('div');
        actions.className = 'row';
        const saveModel = document.createElement('button');
        saveModel.className = 'btn secondary';
        saveModel.type = 'button';
        saveModel.textContent = 'حفظ الموديل';
        saveModel.addEventListener('click', async () => {
          saveModel.disabled = true;
          try {
            await request('/owner/providers/' + encodeURIComponent(provider.providerId) + '/model', {
              method: 'PUT', body: JSON.stringify({ model: modelInput.value })
            });
            status.textContent = 'تم حفظ إعداد الموديل.';
            await loadProviders();
          } catch (error) {
            status.textContent = error.message;
            saveModel.disabled = false;
          }
        });
        const keyLabel = document.createElement('label');
        keyLabel.textContent = 'مفتاح API';
        const keyInput = document.createElement('input');
        keyInput.className = 'input';
        keyInput.type = 'password';
        keyInput.autocomplete = 'off';
        keyInput.maxLength = 4096;
        keyInput.spellcheck = false;
        keyLabel.append(keyInput);
        const saveKey = document.createElement('button');
        saveKey.className = 'btn';
        saveKey.type = 'button';
        saveKey.textContent = 'حفظ المفتاح';
        saveKey.addEventListener('click', async () => {
          let keyValue = keyInput.value;
          keyInput.value = '';
          saveKey.disabled = true;
          try {
            await request('/owner/providers/' + encodeURIComponent(provider.providerId) + '/key', {
              method: 'PUT', body: JSON.stringify({ key: keyValue })
            });
            status.textContent = 'تم حفظ المفتاح في الذاكرة المؤقتة.';
            await loadProviders();
          } catch (error) {
            status.textContent = error.message;
            saveKey.disabled = false;
          } finally {
            keyValue = '';
            keyInput.value = '';
          }
        });
        const deleteKey = document.createElement('button');
        deleteKey.className = 'btn secondary';
        deleteKey.type = 'button';
        deleteKey.textContent = 'مسح المفتاح';
        deleteKey.disabled = !provider.hasKey;
        deleteKey.addEventListener('click', async () => {
          deleteKey.disabled = true;
          try {
            await request('/owner/providers/' + encodeURIComponent(provider.providerId) + '/key', { method: 'DELETE' });
            status.textContent = 'تم مسح المفتاح.';
            await loadProviders();
          } catch (error) {
            status.textContent = error.message;
            deleteKey.disabled = false;
          }
        });
        const consent = document.createElement('button');
        consent.className = 'btn secondary';
        consent.type = 'button';
        consent.textContent = provider.consentGranted ? 'سحب الموافقة' : 'منح الموافقة';
        consent.addEventListener('click', async () => {
          consent.disabled = true;
          try {
            await request('/owner/providers/' + encodeURIComponent(provider.providerId) + '/consent', {
              method: provider.consentGranted ? 'DELETE' : 'PUT',
              ...(provider.consentGranted ? {} : { body: '{}' })
            });
            status.textContent = provider.consentGranted ? 'تم سحب الموافقة.' : 'تم منح الموافقة. المفتاح لا يزال مطلوباً قبل الإرسال.';
            await loadProviders();
          } catch (error) {
            status.textContent = error.message;
            consent.disabled = false;
          }
        });
        actions.append(saveModel, saveKey, deleteKey, consent);
        card.append(heading, origin, state, modelLabel, keyLabel, actions);
        items.append(card);
      }
      status.textContent = (result.providers || []).length
        ? 'إعدادات المزودات الأربعة جاهزة للمراجعة.'
        : 'لا توجد مزودات مسجلة.';
    } catch (error) {
      status.textContent = error.message;
      if (error.status === 401) {
        csrfToken = null;
        setLoggedIn(false);
      }
    }
  }

  loginForm.addEventListener('submit', async event => {
    event.preventDefault();
    loginStatus.textContent = 'جارٍ التحقق…';
    const passwordInput = document.getElementById('password');
    try {
      const result = await request('/owner/login', {
        method: 'POST',
        body: JSON.stringify({ password: passwordInput.value })
      });
      csrfToken = result.csrfToken;
      passwordInput.value = '';
      loginStatus.textContent = '';
      if (result.passwordChangeRequired) {
        window.location.replace('/owner.html');
        return;
      }
      setLoggedIn(true);
      await Promise.all([loadAudit(), loadActionAudit(), loadApprovals(), loadMetrics(), loadProviders()]);
    } catch (error) {
      loginStatus.textContent = error.message;
    }
  });

  document.getElementById('refresh').addEventListener('click', () => Promise.all([loadAudit(), loadActionAudit()]));
  document.getElementById('refresh-metrics').addEventListener('click', loadMetrics);
  document.getElementById('refresh-approvals').addEventListener('click', loadApprovals);
  document.getElementById('logout').addEventListener('click', async () => {
    try {
      await request('/owner/logout', { method: 'POST', body: '{}' });
    } catch (_) {
      // The session may already have expired.
    }
    csrfToken = null;
    terminalApprovals.clear();
    auditRows.replaceChildren();
    document.getElementById('action-audit-rows').replaceChildren();
    metricsSummary.replaceChildren();
    approvalItems.replaceChildren();
    document.getElementById('provider-items').replaceChildren();
    setLoggedIn(false);
    loginStatus.textContent = 'تم تسجيل الخروج.';
  });

  async function restoreSession() {
    setLoggedIn(false);
    try {
      const result = await request('/owner/session', { method: 'GET' });
      csrfToken = result.csrfToken;
      if (result.passwordChangeRequired) {
        window.location.replace('/owner.html');
        return;
      }
      setLoggedIn(true);
      await Promise.all([loadAudit(), loadActionAudit(), loadApprovals(), loadMetrics(), loadProviders()]);
    } catch (error) {
      if (error.status === 503) loginStatus.textContent = 'مصادقة المالك غير مهيأة. اضبط إعدادات المالك ثم أعد تشغيل الخدمة.';
    }
  }

  restoreSession();
})();
