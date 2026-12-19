'use strict';

(() => {
  const form = document.getElementById('runtime-connect-form');
  const codeInput = document.getElementById('runtime-pairing-code');
  const connectButton = document.getElementById('runtime-connect-button');
  const disconnectButton = document.getElementById('runtime-disconnect-button');
  const status = document.getElementById('runtime-connect-status');
  if (!form || !codeInput || !connectButton || !disconnectButton || !status) return;

  const API_VERSION = 1;
  const newCode = [
    ' Generate a new code and try again.',
    ' أنشئ كودًا جديدًا وأعد المحاولة.'
  ];
  const pairingErrors = new Map([
    ['BROWSER_GATEWAY_UNAVAILABLE', [
      'Browser pairing is disabled on this Runtime.',
      'الاقتران من المتصفح مقفول على النسخة دي'
    ]],
    ['LOCAL_RUNTIME_HTTPS_REQUIRED', [
      'Open the ORIENT website over HTTPS to connect.',
      'افتح موقع ORIENT عبر HTTPS عشان تتصل.'
    ]],
    ['LOCAL_NETWORK_PERMISSION_DENIED', [
      'The browser blocked local access. Allow loopback access in site settings and try again.',
      'المتصفح منع الاتصال المحلي. اسمح بالوصول للجهاز من إعدادات الموقع وأعد المحاولة.'
    ]],
    ['BROWSER_PAIRING_CODE_INVALID', [
      'The pairing code is incorrect.' + newCode[0],
      'رمز الاقتران غير صحيح.' + newCode[1]
    ]],
    ['BROWSER_PAIRING_DECLINED', [
      'Pairing was declined in the local app.' + newCode[0],
      'تم رفض الاقتران من التطبيق المحلي.' + newCode[1]
    ]],
    ['BROWSER_PAIRING_EXPIRED', [
      'The pairing request has expired.' + newCode[0],
      'انتهت صلاحية طلب الاقتران.' + newCode[1]
    ]],
    ['BROWSER_VERSION_INCOMPATIBLE', [
      'Incompatible version. Update the local ORIENT Runtime and try again.',
      'الإصدار غير متوافق. حدّث تطبيق ORIENT المحلي وأعد المحاولة.'
    ]]
  ]);
  class NetworkFailure extends Error {}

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

  function showPairingFailure(error) {
    const [english, arabic] = error instanceof NetworkFailure
      ? ['Could not connect. Check that the local ORIENT app is running and review local network access in site settings, then try again.',
        'تعذّر الاتصال. تأكد إن تطبيق ORIENT المحلي شغّال وراجع إذن الاتصال المحلي في إعدادات الموقع، ثم أعد المحاولة.']
      : pairingErrors.get(error.message) || ['Could not complete the request. Try again.',
        'تعذّر إكمال الطلب. أعد المحاولة.'];
    show(english, true, arabic);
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
    let response;
    try {
      response = await fetch(runtimeBase + path, {
        method, mode: 'cors', credentials: 'omit', cache: 'no-store', redirect: 'error',
        headers, body: body === undefined ? undefined : JSON.stringify(body)
      });
    } catch (error) {
      throw new NetworkFailure('The Runtime response was unavailable', { cause: error });
    }
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result?.code || 'LOCAL_RUNTIME_REQUEST_FAILED');
    return result;
  }

  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (sessionToken || connectButton.disabled) return;
    if (window.location.protocol !== 'https:') {
      showPairingFailure(new Error('LOCAL_RUNTIME_HTTPS_REQUIRED'));
      return;
    }
    const code = codeInput.value.trim();
    if (!/^\d{6}$/.test(code)) {
      show('Enter the six-digit pairing code.', true, 'أدخل رمز الاقتران المكوّن من ستة أرقام.');
      return;
    }
    connectButton.disabled = true;
    show('Checking local Runtime compatibility…', false, 'جارٍ التحقق من توافق نواة التشغيل المحلية…');
    try {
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
    } catch (error) {
      sessionToken = null;
      setText(connectButton, 'Retry connection', 'إعادة محاولة الاتصال');
      showPairingFailure(error);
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
      show('Disconnected in this tab. Close the session from the local Runtime.',
        true, 'تم قطع الاتصال في الصفحة. أغلق الجلسة من نواة التشغيل المحلية.');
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
