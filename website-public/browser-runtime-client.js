'use strict';

(() => {
  const form = document.getElementById('runtime-connect-form');
  const codeInput = document.getElementById('runtime-pairing-code');
  const connectButton = document.getElementById('runtime-connect-button');
  const disconnectButton = document.getElementById('runtime-disconnect-button');
  const status = document.getElementById('runtime-connect-status');
  if (!form || !codeInput || !connectButton || !disconnectButton || !status) return;

  const API_VERSION = 1;
  let sessionToken = null;
  const runtimeBase = 'http://127.0.0.1:8080';

  function setText(element, english, arabic) {
    element.dataset.en = english;
    element.dataset.ar = arabic;
    element.textContent = document.documentElement.lang === 'ar' ? arabic : english;
  }

  function show(message, error = false, arabic = message) {
    setText(status, message, arabic);
    status.classList.toggle('error', error);
  }

  function showConnectionFailure() {
    show('Could not connect. Open the local ORIENT app for details, then try again.',
      true, 'تعذّر الاتصال. افتح تطبيق ORIENT المحلي للتفاصيل، ثم أعد المحاولة.');
  }

  async function loopbackPermissionDenied() {
    if (!navigator.permissions?.query) return false;
    for (const name of ['loopback-network', 'local-network-access']) {
      try {
        const permission = await navigator.permissions.query({ name });
        return permission.state === 'denied';
      } catch {
        // The browser may only recognize its earlier permission name.
      }
    }
    return false;
  }

  async function call(path, { method = 'GET', body, token } = {}) {
    const headers = { Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (token) {
      headers.Authorization = 'Bearer ' + token;
      headers['X-ORIENT-API-Version'] = String(API_VERSION);
    }
    const response = await fetch(runtimeBase + path, {
      method, mode: 'cors', credentials: 'omit', cache: 'no-store', redirect: 'error',
      headers, body: body === undefined ? undefined : JSON.stringify(body)
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.code || 'LOCAL_RUNTIME_REQUEST_FAILED');
    return result;
  }

  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (sessionToken || connectButton.disabled) return;
    const code = codeInput.value.trim();
    if (!/^\d{6}$/.test(code)) {
      showConnectionFailure();
      return;
    }
    connectButton.disabled = true;
    show('Checking local Runtime compatibility…', false, 'جارٍ التحقق من توافق نواة التشغيل المحلية…');
    try {
      if (window.location.protocol !== 'https:') throw new Error('LOCAL_RUNTIME_HTTPS_REQUIRED');
      if (await loopbackPermissionDenied()) throw new Error('LOCAL_NETWORK_PERMISSION_DENIED');
      const version = await call('/browser-runtime/version');
      if (version.apiVersion !== API_VERSION) throw new Error('BROWSER_VERSION_INCOMPATIBLE');
      const pairing = await call('/browser-runtime/pair/request', {
        method: 'POST', body: { code, apiVersion: API_VERSION }
      });
      codeInput.value = '';
      show('Request sent. Approve this browser in the Runtime pairing screen.', false, 'تم إرسال الطلب. وافق على المتصفح في شاشة الاقتران المحلية.');
      const deadline = Date.now() + 120_000;
      while (Date.now() < deadline) {
        const result = await call('/browser-runtime/pair/status', {
          method: 'POST',
          body: { requestId: pairing.requestId, apiVersion: API_VERSION }
        });
        if (result.status === 'paired' && typeof result.token === 'string') {
          sessionToken = result.token;
          const session = await call('/browser-runtime/session', { token: sessionToken });
          const expiresAt = new Date(session.session.expiresAt).toISOString();
          setText(connectButton, 'Connect to my Runtime', 'اتصل بنواة التشغيل');
          connectButton.hidden = true;
          disconnectButton.hidden = false;
          show('Connected. Session expires ' + expiresAt + '.', false, 'متصل. تنتهي الجلسة في ' + expiresAt + '.');
          return;
        }
        await wait(1000);
      }
      throw new Error('BROWSER_PAIRING_EXPIRED');
    } catch {
      sessionToken = null;
      setText(connectButton, 'Retry connection', 'إعادة محاولة الاتصال');
      showConnectionFailure();
    } finally {
      connectButton.disabled = false;
    }
  });

  disconnectButton.addEventListener('click', async () => {
    const token = sessionToken;
    sessionToken = null;
    disconnectButton.hidden = true;
    connectButton.hidden = false;
    try {
      if (token) await call('/browser-runtime/session', { method: 'DELETE', token });
      show('Disconnected. The browser session has been revoked.', false, 'تم قطع الاتصال وإلغاء جلسة المتصفح.');
    } catch {
      showConnectionFailure();
    }
  });

  connectButton.disabled = false;
  window.addEventListener('pagehide', () => {
    sessionToken = null;
    codeInput.value = '';
    disconnectButton.hidden = true;
    connectButton.hidden = false;
    setText(connectButton, 'Connect to my Runtime', 'وصّل جهازك');
    show('Enter a new one-time code to connect.', false, 'أدخل رمز اقتران جديد للاتصال.');
  });
})();
