'use strict';

(() => {
  const loginCard = document.getElementById('login-card');
  const consolePanel = document.getElementById('console');
  const loginForm = document.getElementById('login-form');
  const loginStatus = document.getElementById('login-status');
  const auditStatus = document.getElementById('audit-status');
  const auditRows = document.getElementById('audit-rows');
  const metricsStatus = document.getElementById('metrics-status');
  const metricsSummary = document.getElementById('metrics-summary');
  const metricsWindows = document.getElementById('metrics-windows');
  const metricsUpdated = document.getElementById('metrics-updated');
  let csrfToken = null;
  let refreshTimer = null;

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
      throw error;
    }
    return payload;
  }

  async function loadAudit() {
    auditStatus.textContent = 'جارٍ تحميل السجل…';
    auditRows.replaceChildren();
    try {
      const result = await request('/owner/activity', { method: 'GET' });
      for (const event of result.events || []) {
        const row = document.createElement('tr');
        row.append(
          textCell(event.timestamp),
          textCell(event.route),
          textCell(event.method),
          textCell(event.statusCode),
          textCell(event.authenticationOutcome),
          textCell(event.durationMs == null ? '' : event.durationMs + ' ms')
        );
        auditRows.append(row);
      }
      auditStatus.textContent = (result.events || []).length ? 'تم تحميل أحدث الأحداث.' : 'لا توجد أحداث مسجلة بعد.';
    } catch (error) {
      auditStatus.textContent = 'تعذر تحميل سجل النشاط.';
      if (error.status === 401) {
        csrfToken = null;
        setLoggedIn(false);
      }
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
      'approval.requested': 'طُلبت الموافقة', 'approval.granted': 'تمت الموافقة',
      'approval.denied': 'رُفضت الموافقة', 'approval.expired': 'انتهت الموافقة'
    };
    try {
      const { events } = await request('/owner/action-audit');
      for (const event of events) {
        const row = document.createElement('tr');
        row.append(textCell(event.sequence), textCell(event.timestamp),
          textCell(labels[event.type]), textCell(event.tool), textCell(event.step));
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
      await Promise.all([loadAudit(), loadActionAudit(), loadMetrics(), loadProviders()]);
    } catch (error) {
      loginStatus.textContent = error.message;
    }
  });

  document.getElementById('refresh').addEventListener('click', () => Promise.all([loadAudit(), loadActionAudit()]));
  document.getElementById('refresh-metrics').addEventListener('click', loadMetrics);
  document.getElementById('logout').addEventListener('click', async () => {
    try {
      await request('/owner/logout', { method: 'POST', body: '{}' });
    } catch (_) {
      // The session may already have expired.
    }
    csrfToken = null;
    auditRows.replaceChildren();
    document.getElementById('action-audit-rows').replaceChildren();
    metricsSummary.replaceChildren();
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
      await Promise.all([loadAudit(), loadActionAudit(), loadMetrics(), loadProviders()]);
    } catch (error) {
      if (error.status === 503) loginStatus.textContent = 'مصادقة المالك غير مهيأة. اضبط إعدادات المالك ثم أعد تشغيل الخدمة.';
    }
  }

  restoreSession();
})();
