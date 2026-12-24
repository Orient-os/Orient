'use strict';

(() => {
  const $ = id => document.getElementById(id);
  const transcript = $('transcript'), message = $('message'), status = $('session-status');
  let sessionTag = null, generation = 0, busy = false, closed = false;
  let controller = new AbortController();
  function controls(enabled) {
    message.disabled = $('send').disabled = $('list').disabled = !enabled;
  }
  function clear() {
    generation++;
    controller.abort();
    controller = new AbortController();
    sessionTag = null;
    busy = false;
    transcript.replaceChildren();
    message.value = '';
    controls(false);
  }
  function expire() {
    clear();
    status.textContent = 'انتهت الجلسة. سجّل الدخول مرة أخرى.';
    location.replace('/auth');
  }
  function bubble(text, kind) {
    const el = document.createElement('div');
    el.className = 'bubble ' + kind;
    el.textContent = text;
    transcript.append(el);
    while (transcript.childElementCount > 40) transcript.firstChild.remove();
  }
  async function read(path, headers = {}) {
    return fetch(path, { credentials: 'same-origin', cache: 'no-store', headers, signal: controller.signal });
  }
  async function start() {
    clear();
    if (closed || document.hidden) return;
    const ticket = generation;
    try {
      const response = await read('/user/chat/session');
      if (ticket !== generation) return;
      if (response.status === 401) return expire();
      if (!response.ok) throw Error('unavailable');
      const data = await response.json();
      if (ticket !== generation) return;
      if (!/^[a-f0-9]{64}$/.test(data.sessionTag || '')) throw Error('invalid session');
      sessionTag = data.sessionTag;
      status.textContent = 'جلسة مستخدم متصلة · قراءة فقط';
      controls(true);
      bubble('أهلًا بك. اعرض مهامك أو اطلب حالة مهمة من القائمة.', 'reply');
    } catch {
      if (ticket === generation) status.textContent = 'تعذر التحقق من الجلسة. أعد فتح الصفحة.';
    }
  }
  async function query(text) {
    if (!sessionTag || busy || closed || document.hidden || !text || text.length > 4000) return;
    const ticket = generation;
    busy = true; controls(false); message.value = '';
    try {
      // Validate the original session even for unsupported messages; no user
      // text, task ID or arbitrary prompt is sent to the server.
      const check = await read('/user/chat/session');
      if (ticket !== generation) return;
      if (check.status === 401) return expire();
      if (!check.ok) throw Error('unavailable');
      const session = await check.json();
      if (ticket !== generation) return;
      if (session.sessionTag !== sessionTag) return expire();
      const list = /^(مهامي|عرض مهامي|list tasks)$/iu.test(text);
      const detail = /^(?:حالة|status)\s+([A-Za-z0-9_-]{1,200})$/iu.exec(text);
      bubble(text, 'user');
      if (!list && !detail) {
        bubble('الإجابات العامة وتنفيذ الطلبات غير متاحين بعد.', 'reply');
        return;
      }
      const response = await read('/user/chat/tasks?limit=100', { 'X-Orient-User-Chat-Session': sessionTag });
      if (ticket !== generation) return;
      if (response.status === 401) return expire();
      if (!response.ok) throw Error('unavailable');
      const data = await response.json();
      if (ticket !== generation) return;
      if (!Array.isArray(data.items) || data.items.length > 100) throw Error('invalid list');
      // A different login can replace the browser cookie while the network
      // response is in flight. Recheck before displaying any task projection.
      const finalCheck = await read('/user/chat/session');
      if (ticket !== generation) return;
      if (finalCheck.status === 401) return expire();
      if (!finalCheck.ok) throw Error('unavailable');
      const current = await finalCheck.json();
      if (ticket !== generation) return;
      if (current.sessionTag !== sessionTag) return expire();
      const tasks = data.items;
      if (detail) {
        const item = tasks.find(task => task.id === detail[1]);
        bubble(item ? 'المهمة: ' + item.id + '\nالحالة: ' + item.status : 'المهمة غير موجودة في قائمتك المعروضة.', 'reply');
      } else {
        const summary = tasks.length ? tasks.map(task => task.id + ' · ' + task.status).join('\n') : 'لا توجد مهام في حسابك.';
        bubble(data.page?.total > 100 ? summary + '\nتُعرض أول 100 مهمة فقط؛ توجد مهام أخرى في حسابك.' : summary, 'reply');
      }
    } catch {
      if (ticket === generation) bubble('تعذر قراءة حالة المهام. حاول مرة أخرى.', 'reply');
    } finally {
      if (ticket === generation) { busy = false; controls(Boolean(sessionTag)); }
    }
  }
  $('composer').addEventListener('submit', event => { event.preventDefault(); void query(message.value.trim()); });
  $('list').addEventListener('click', () => void query('مهامي'));
  $('logout').addEventListener('click', async () => {
    closed = true; clear();
    try {
      const response = await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' }, body: '{}' });
      if (!response.ok) throw Error('logout failed');
      location.replace('/auth');
    } catch {
      status.textContent = 'تعذر تأكيد تسجيل الخروج. حاول مرة أخرى.';
    }
  });
  // Never reuse visible conversation state across backgrounding, BFCache,
  // logout, password rotation, or a replaced account cookie.
  document.addEventListener('visibilitychange', () => { if (document.hidden) clear(); else void start(); });
  window.addEventListener('pagehide', clear);
  window.addEventListener('pageshow', event => { if (event.persisted) void start(); });
  void start();
})();
