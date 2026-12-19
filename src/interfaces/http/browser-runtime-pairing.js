'use strict';

(() => {
  const code = document.getElementById('pairing-code');
  const expiry = document.getElementById('code-expiry');
  const status = document.getElementById('status');
  const pending = document.getElementById('pending');
  const sessions = document.getElementById('sessions');
  const createCode = document.getElementById('create-code');
  let csrfToken = null;

  async function request(path, options = {}) {
    const response = await fetch(path, {
      cache: 'no-store',
      credentials: 'same-origin',
      ...options,
      headers: {
        Accept: 'application/json',
        ...(options.method === 'POST' && csrfToken ? { 'X-ORIENT-CSRF': csrfToken } : {}),
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        ...(options.headers || {})
      }
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.code || 'REQUEST_FAILED');
    return result;
  }

  function showRequestError(error, fallback) {
    const messages = {
      BROWSER_GATEWAY_UNAVAILABLE: 'الاقتران من المتصفح مقفول على النسخة دي',
      BROWSER_LOCAL_AUTH_REQUIRED: 'سجّل الدخول محليًا بحسابك لإدارة الاقتران.',
      OWNER_AUTH_NOT_CONFIGURED: 'مصادقة المالك غير مهيأة.',
      OWNER_PASSWORD_CHANGE_REQUIRED: 'غيّر كلمة مرور المالك قبل إدارة الاقتران.',
      BROWSER_LOCAL_CSRF_REJECTED: 'أعد تحميل الصفحة للتحقق من جلستك المحلية.'
    };
    if (!Object.hasOwn(messages, error.message)) {
      status.textContent = fallback;
      return;
    }

    csrfToken = null;
    createCode.disabled = true;
    code.textContent = '— — — — — —';
    expiry.textContent = '';
    pending.replaceChildren();
    sessions.replaceChildren();
    status.textContent = messages[error.message];
  }

  function button(label, action, danger = false) {
    const element = document.createElement('button');
    element.type = 'button';
    element.className = danger ? 'btn danger' : 'btn';
    element.textContent = label;
    element.addEventListener('click', action);
    return element;
  }

  async function decidePairing(path, requestId, message) {
    try {
      await request(path, { method: 'POST', body: JSON.stringify({ requestId }) });
      status.textContent = message;
      await refresh();
    } catch (error) {
      showRequestError(error, 'تعذر تحديث طلب الاقتران.');
    }
  }

  async function refresh() {
    try {
      const [pendingResult, sessionResult] = await Promise.all([
        request('/browser-runtime/local/pending', { method: 'POST', body: '{}' }),
        request('/browser-runtime/local/sessions', { method: 'POST', body: '{}' })
      ]);
      if (!csrfToken) return;
      pending.replaceChildren();
      if (!pendingResult.pairings.length) {
        pending.textContent = 'لا توجد طلبات معلقة.';
      } else {
        for (const item of pendingResult.pairings) {
          const row = document.createElement('div');
          row.className = 'item';
          const description = document.createElement('p');
          description.textContent = item.origin + ' · ينتهي ' + item.expiresAt;
          const actions = document.createElement('div');
          actions.className = 'row';
          actions.append(
            button('موافقة على هذا المتصفح', () => decidePairing(
              '/browser-runtime/local/approve', item.requestId, 'تمت الموافقة. سيستلم المتصفح جلسة محدودة الصلاحية.'
            )),
            button('رفض الاقتران', () => decidePairing(
              '/browser-runtime/local/decline', item.requestId, 'تم رفض الاقتران.'
            ), true)
          );
          row.append(description, actions);
          pending.append(row);
        }
      }
      sessions.replaceChildren();
      if (!sessionResult.sessions.length) {
        sessions.textContent = 'لا توجد جلسات نشطة.';
      } else {
        for (const item of sessionResult.sessions) {
          const row = document.createElement('div');
          row.className = 'item';
          const description = document.createElement('p');
          description.textContent = (item.role === 'owner' ? 'مالك' : 'مستخدم') + ' · ' + item.origin + ' · تنتهي ' + item.expiresAt;
          row.append(description, button('إلغاء الجلسة', async () => {
            try {
              await request('/browser-runtime/local/revoke', {
                method: 'POST',
                body: JSON.stringify({ sessionId: item.sessionId })
              });
              status.textContent = 'تم إلغاء الجلسة.';
              await refresh();
            } catch (error) { showRequestError(error, 'تعذر إلغاء الجلسة.'); }
          }, true));
          sessions.append(row);
        }
      }
    } catch (error) {
      showRequestError(error, 'تعذر تحديث حالة الاقتران.');
    }
  }

  createCode.addEventListener('click', async () => {
    try {
      const result = await request('/browser-runtime/local/challenge', { method: 'POST', body: '{}' });
      code.textContent = result.code;
      expiry.textContent = 'ينتهي الكود: ' + result.expiresAt;
      status.textContent = 'الكود صالح لاستخدام واحد فقط.';
      await refresh();
    } catch (error) {
      showRequestError(error, 'تعذر إنشاء كود الاقتران.');
    }
  });

  async function initialize() {
    try {
      const session = await request('/browser-runtime/local/context');
      if (session.passwordChangeRequired) throw new Error('OWNER_PASSWORD_CHANGE_REQUIRED');
      if (!session.csrfToken) throw new Error('BROWSER_LOCAL_AUTH_REQUIRED');
      csrfToken = session.csrfToken;
      createCode.disabled = false;
      await refresh();
    } catch (error) {
      showRequestError(error, 'تعذر التحقق من جلستك المحلية.');
    }
  }

  void initialize();
  setInterval(() => {
    if (csrfToken) void refresh();
  }, 3000);
})();
