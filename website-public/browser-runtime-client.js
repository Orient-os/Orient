'use strict';

(() => {
  const form = document.getElementById('runtime-connect-form');
  const codeInput = document.getElementById('runtime-pairing-code');
  const connectButton = document.getElementById('runtime-connect-button');
  const disconnectButton = document.getElementById('runtime-disconnect-button');
  const status = document.getElementById('runtime-connect-status');
  if (!form || !codeInput || !connectButton || !disconnectButton || !status) return;

  const API_VERSION = 1;
  const connectionErrors = new Map([
    ['BROWSER_GATEWAY_UNAVAILABLE', [
      'Browser pairing is disabled on this Runtime.',
      'الاقتران من المتصفح مقفول على النسخة دي'
    ]],
    ['LOCAL_NETWORK_PERMISSION_DENIED', [
      "The browser permission was denied. To try again, open site settings, allow loopback access, then select Retry connection.",
      'رفض المتصفح إذن الاتصال المحلي. إذا أردت المحاولة مجددًا، اسمح بالاتصال بهذا الجهاز من إعدادات الموقع ثم اختر إعادة محاولة الاتصال.'
    ]],
    ['LOCAL_RUNTIME_UNREACHABLE_OR_PERMISSION_REQUIRED', [
      "Could not reach the local Runtime. Check that ORIENT is running and review this site's local network permission, then select Retry connection.",
      'تعذر الوصول إلى نواة التشغيل المحلية. تأكد من تشغيل ORIENT وراجع إذن الاتصال المحلي في إعدادات الموقع، ثم اختر إعادة محاولة الاتصال.'
    ]],
    ['LOCAL_RUNTIME_HTTPS_REQUIRED', [
      'Open the ORIENT website over HTTPS to connect to the local Runtime.',
      'افتح موقع ORIENT عبر HTTPS للاتصال بنواة التشغيل المحلية.'
    ]],
    ['BROWSER_PAIRING_DECLINED', [
      'Pairing was declined in the Runtime. To try again, generate a new one-time code in the Runtime and select Retry connection.',
      'تم رفض الاقتران في نواة التشغيل. إذا أردت المحاولة مجددًا، أنشئ كودًا جديدًا لمرة واحدة ثم اختر إعادة محاولة الاتصال.'
    ]],
    ['BROWSER_PAIRING_CODE_INVALID', [
      'The pairing code is invalid or expired. Generate a new one-time code and select Retry connection.',
      'رمز الاقتران غير صحيح أو انتهت صلاحيته. أنشئ كودًا جديدًا لمرة واحدة ثم اختر إعادة محاولة الاتصال.'
    ]],
    ['BROWSER_PAIRING_EXPIRED', [
      'The pairing request expired. Generate a new one-time code and select Retry connection.',
      'انتهت صلاحية طلب الاقتران. أنشئ كودًا جديدًا لمرة واحدة ثم اختر إعادة محاولة الاتصال.'
    ]],
    ['BROWSER_VERSION_INCOMPATIBLE', [
      'This website and the local Runtime use incompatible versions. Update the Runtime and select Retry connection.',
      'إصدار نواة التشغيل المحلية غير متوافق مع هذا الموقع. حدّث نواة التشغيل ثم اختر إعادة محاولة الاتصال.'
    ]]
  ]);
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
    } catch {
      const denied = await loopbackPermissionDenied();
      throw new Error(denied ? 'LOCAL_NETWORK_PERMISSION_DENIED' : 'LOCAL_RUNTIME_UNREACHABLE_OR_PERMISSION_REQUIRED');
    }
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
      show('Enter the six-digit pairing code.', true, 'أدخل رمز الاقتران المكوّن من ستة أرقام.');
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
    } catch (error) {
      sessionToken = null;
      const [message, arabic] = connectionErrors.get(error.message) || [
        'Could not connect. Check that the local Runtime is running, then select Retry connection.',
        'تعذر الاتصال. تأكد من تشغيل نواة التشغيل المحلية ثم اختر إعادة محاولة الاتصال.'
      ];
      setText(connectButton, 'Retry connection', 'إعادة محاولة الاتصال');
      show(message, true, arabic);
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
    } catch (_) {
      show('Disconnected in this tab. Close the session in the local Runtime to revoke it.', true, 'تم قطع الاتصال في الصفحة. ألغِ الجلسة من نواة التشغيل المحلية.');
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
