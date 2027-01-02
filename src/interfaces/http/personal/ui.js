'use strict';
(() => {
  const D = document,
    el = (id) => D.getElementById(id),
    root = el('orient'),
    box = el('window');

  const t = (ar, en) => (lang === 'ar' ? ar : en);
  const h = (value) =>
    String(value ?? '').replace(
      /[&<>"']/g,
      (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]
    );
  const icon = (name, size = 20) =>
    `<svg class="ico" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${symbols[name] || ''}</svg>`;
  const B = (act, label, cls = '', other = '') =>
    `<button type="button" data-do="${act}" class="${cls}" ${other}>${label}</button>`;
  const ib = (act, name, label, cls = '', size = 20) =>
    B(act, icon(name, size), 'ib ' + cls, `aria-label="${h(label)}" title="${h(label)}"`);
  const titlemark = `<span class="word" dir="ltr">ORIENT</span>`;
  const wrap = (x) => `<bdi>${h(x)}</bdi>`;
  const dateShort = (n) =>
    new Date(n).toLocaleString(t('ar-EG', 'en-GB'), {
      day: 'numeric',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit'
    });
  function download(data, mime, name) {
    const url = URL.createObjectURL(new Blob([data], { type: mime }));
    const a = D.createElement('a');
    a.href = url;
    a.download = name;
    D.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 20000);
  }

  const base = '/api/v1/user/chat',
    auth = '/api/auth/';
  let lang = 'ar',
    theme = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  let account,
    csrf,
    tag,
    initTag,
    taskTag,
    rows,
    conv,
    tasks,
    total,
    offset,
    checklist,
    dayDate,
    taskNotice,
    limited,
    chats,
    cursor,
    draft,
    mode,
    when,
    view,
    unknown,
    truncated;
  let running = false,
    pendingIntent = null,
    activeTodayWrite = null,
    timer,
    epoch = 0,
    installEvent;

  let library, editing, filterText;
  function clearSpace() {
    library = null;
    editing = null;
    filterText = '';
  }
  async function showWorkspace() {
    const list = await personal({ kind: 'files' });
    editing = null;
    filterText = '';
    library = list;
    view = 'workspace';
    render();
  }
  function editor(item = {}) {
    editing = {
      id: item.id,
      revision: item.revision,
      title: item.title || '',
      input: item.input || '',
      dirty: false
    };
    view = 'workspace';
    render();
    el('file-body').value = editing.input;
    el('file-title').focus();
  }
  function selectedFile() {
    const { id, revision } = editing;
    return id ? { id, revision: String(revision) } : {};
  }
  async function saveFile(copy = false) {
    const body = {
      kind: 'save',
      title: editing.title,
      input: editing.input,
      ...(copy ? {} : selectedFile())
    };
    let res;
    try {
      res = await personal(body);
    } catch (e) {
      if (e.message === 'WORKSPACE_CHANGED' || e.status === 404) {
        return show(
          t('الملف اتغيّر', 'File changed'),
          '<p>' +
            t(
              'في نسخة أحدث أو الملف اتحذف. احتفظ بتعديلك كنسخة مستقلة.',
              'The file changed or was removed. Keep your edit in a separate copy.'
            ) +
            '</p><div class="actions">' +
            B('save-copy', t('حفظ نسخة', 'Save a copy'), 'primary') +
            B('close', t('العودة للمحرر', 'Back to editor'), 'outline') +
            '</div>'
        );
      }
      if (e.message === 'WORKSPACE_FULL')
        return notice(
          t(
            'مساحتك ممتلئة. نزّل ملفًا ثم احذفه لتوفير مساحة.',
            'Workspace full. Download and remove a file to make room.'
          )
        );
      if (!e.status || e.status >= 500)
        return notice(
          t(
            'تعذّر تأكيد الحفظ. راجع مساحة عملك قبل إعادة المحاولة.',
            'Save unconfirmed. Check your workspace before retrying.'
          )
        );
      throw e;
    }
    editing = { ...res.item, dirty: false };
    render();
    await showWorkspace();
    notice(t('تم الحفظ في مساحة عملك.', 'Saved to your workspace.'));
  }
  const folded = (str) =>
    str
      .normalize('NFKD')
      .toLowerCase()
      .replace(/[\u064b-\u065f\u0640]/gu, '');
  function filterLibrary() {
    const query = folded(filterText.trim());
    let shown = 0;
    for (const item of root.querySelectorAll('[data-file-index]')) {
      const f = library.items[Number(item.dataset.fileIndex)];
      item.hidden = !folded(f.title).includes(query);
      if (!item.hidden) shown++;
    }
    if (el('empty-search')) el('empty-search').hidden = shown > 0;
  }
  function workspace() {
    if (editing) {
      const validForAssistant = editing.input.length <= 4000 && editing.input.trim();
      return `<div class="inner"><div class="bar"><h1>${editing.id ? t('تعديل الملف', 'Edit file') : t('ملف جديد', 'New file')}</h1>${ib('workspace', 'X', t('إغلاق', 'Close'))}</div>
 <form id="editor" class="stack">
 <label>${t('اسم الملف', 'File name')}<input id="file-title" dir="auto" required maxlength="90" autocomplete="off" value="${h(editing.title)}"></label>
 <label>${t('المحتوى', 'Contents')}<textarea id="file-body" dir="auto" class="editfield" maxlength="8000" required spellcheck="false">${h(editing.input)}</textarea></label>
 <small id="file-count">${editing.input.length} / 8000</small>
 <div class="actions"> <button id="file-save" class="primary" type="submit">${t('حفظ', 'Save')}</button>
 ${B('use-file', icon('MessageCircle', 17) + t('استخدم مع المساعد', 'Use with assistant'), 'outline', validForAssistant ? '' : 'disabled')}
 ${ib('file-download', 'Download', t('تنزيل النص', 'Download text'))}
 ${editing.id ? ib('remove', 'Trash2', t('حذف الملف', 'Delete file'), 'danger') : ''}</div>
 <p class="hint">${t('يستقبل المساعد حتى ٤٠٠٠ حرف من الملف الذي تختاره فقط.', 'The assistant accepts up to 4,000 characters from the file you select.')}</p></form></div>`;
    }
    return `<section class="inner">
 <div class="bar"><h1>${t('مساحة عملي', 'My workspace')}</h1>${ib('workspace', 'RefreshCw', t('تحديث الملفات', 'Refresh files'))}</div>
 <p class="muted">${t('ملفاتك الخاصة على هذا المحرك. افتحها من أي جهاز متصل بنفس الحساب.', 'Your private files on this runtime. Sign in to the same account to access them on another connected device.')}</p>
 <div class="actions">${B('write', icon('Plus', 17) + t('ملف جديد', 'New file'), 'primary')}${B('import', icon('Upload', 17) + t('استيراد نص', 'Import text'), 'outline')}${library.items.length ? B('ask', toolLabel('ask'), 'outline') : ''}</div>
 ${
   library.items.length
     ? `<label class="finder">${icon('Search')}<input id="file-search" autocomplete="off" value="${h(filterText)}" type="search" aria-label="${t('بحث', 'Search')}" placeholder="${t('ابحث باسم الملف', 'Find a file by name')}"></label>
 <div class="list">${library.items.map((f, i) => `<div class="listrow" data-file-index="${i}">${B('read:' + f.id, icon('FileText') + '<span class="cut" dir="auto">' + h(f.title) + '</span><small>' + h(dateShort(f.updatedAt)) + '</small>', 'flat')}</div>`).join('')}</div>
 <p class="empty" id="empty-search" hidden>${t('لا توجد نتائج.', 'No matches.')}</p>`
     : `<div class="empty">${icon('FolderClosed', 36)}<p>${t('مساحتك جاهزة لأول ملف.', 'Ready for your first file.')}</p></div>`
 }
 <div class="space-usage"><progress max="${library.maxBytes}" value="${library.bytes}" aria-label="${t('المساحة المستخدمة', 'Space used')}"></progress>
 <small>${library.items.length} / ${library.maxFiles} ${t('ملف', 'files')} · ${Math.ceil(library.bytes / 1024)} / 512 KB</small></div></section>`;
  }
  function localIntent(raw) {
    const rules = [
      ['ask', /^(?:اسأل ملفاتي|ابحث في ملفاتي(?: عن)?|search my files(?: for)?)\s*[:،,\-\n ]\s*(.+)$/isu],
      [
        'plan',
        /^(?:رتّ?ب يومي|نظّ?م (?:يومي|مهامي)|خطّ?ط يومي|plan my day|make a checklist)\s*[:،,\-\n ]\s*(.+)$/isu
      ],
      ['letter', /^(?:اكتب (?:لي )?رسالة|جهّ?ز رسالة|draft (?:a )?message)\s*[:،,\-\n ]\s*(.+)$/isu],
      [
        'summary',
        /^(?:لخّ?ص(?: (?:هذا )?النص)?|حلّ?ل النص|summari[sz]e(?: this text)?)\s*[:،,\-\n ]\s*(.+)$/isu
      ]
    ];
    for (const [kind, rx] of rules) {
      const value = rx.exec(raw)?.[1].trim();
      if (value) return { kind, input: value };
    }
    return null;
  }
  function reset() {
    pendingIntent = activeTodayWrite = null;
    clearSpace();
    epoch++;
    account = csrf = tag = initTag = taskTag = conv = cursor = unknown = null;
    rows = [];
    tasks = [];
    chats = [];
    checklist = [];
    dayDate = taskNotice = '';
    limited = false;
    draft = when = '';
    mode = 'chat';
    view = 'login';
    offset = total = 0;
    truncated = false;
    box.close();
    box.replaceChildren();
    el('toast').classList.remove('show');
    el('toast').textContent = '';
    el('picker').value = '';
    root.replaceChildren();
  }
  reset();
  function notice(text) {
    const n = el('toast');
    n.textContent = text;
    n.classList.add('show');
    clearTimeout(timer);
    timer = setTimeout(() => n.classList.remove('show'), 4600);
  }
  function show(title, body) {
    box.innerHTML = `<div class="dialoghead"><h2 id="dialog-title">${title}</h2>${ib('close', 'X', t('إغلاق', 'Close'))}</div><section class="dialogbody">${body}</section>`;
    if (!box.open) box.showModal();
  }
  const problem = (code, status = 0, delay = 0) => Object.assign(new Error(code), { status, delay });
  async function api(path, data, headers = {}) {
    const response = await fetch(path, {
      method: data ? 'POST' : 'GET',
      credentials: 'same-origin',
      mode: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
      headers: {
        Accept: 'application/json',
        ...(data ? { 'Content-Type': 'application/json' } : {}),
        ...headers
      },
      body: data ? JSON.stringify(data) : undefined
    });
    const payload = await response.json();
    if (!response.ok)
      throw problem(
        payload.code || 'UNAVAILABLE',
        response.status,
        Number(response.headers.get('Retry-After'))
      );
    return payload;
  }
  const proof = () => ({
    'X-Orient-User-Chat-Session': tag,
    'X-Orient-CSRF': csrf,
    ...(initTag ? { 'X-Orient-User-Chat-Init': initTag } : {})
  });
  async function validateSession() {
    const s = await api(base + '/session');
    if (!tag || tag !== s.sessionTag) throw problem('SESSION_CHANGED', 401);
  }
  async function connect() {
    const s = await api(base + '/session');
    const who = await api(auth + 'me');
    if (who.role !== 'user' || !s.sessionTag || !s.csrfToken) throw problem('SESSION_CHANGED', 401);
    const binding = await api('/user/chat/session');
    if (s.sessionTag !== (await api(base + '/session')).sessionTag) throw problem('SESSION_CHANGED', 401);
    reset();
    account = who.username;
    csrf = s.csrfToken;
    tag = s.sessionTag;
    taskTag = binding.sessionTag;
    view = 'chat';
    render();
  }
  async function initialize() {
    await validateSession();
    if (!initTag) {
      const value = await api(base + '/initialize', {}, proof());
      if (!value.initTag) throw problem('INIT_FAILED');
      initTag = value.initTag;
    }
  }
  async function personal(body, beforeSend) {
    await initialize();
    if (beforeSend && !beforeSend()) throw problem('DEFERRED_STALE');
    const result = await api(base + '/personal', body, proof());
    await validateSession();
    return result;
  }
  function failure(err) {
    if (err.message === 'DEFERRED_STALE')
      return t('اتغيّر الطلب المؤجل. راجع الحالة قبل الطلب مرة أخرى.', 'The deferred request changed. Review the current state before trying again.');
    if (err.message === 'DAY_FULL')
      return t(
        'اليوم يتّسع لـ٢٥٠ بندًا. راجع القوائم المحفوظة.',
        'Today is limited to 250 items. Review saved lists.'
      );
    if (err.message === 'WORKSPACE_FULL')
      return t(
        'المساحة ممتلئة. نزّل نسخة من ملفاتك قبل إخلاء مساحة.',
        'Workspace full. Back up your files before making room.'
      );
    if (err.message === 'WORKSPACE_CHANGED')
      return t(
        'الملف اتغيّر على جهاز تاني. حدّث مساحة العمل.',
        'The file changed in another session. Refresh your workspace.'
      );
    if (err.status === 429)
      return err.delay
        ? t('اطلب البيانات مجددًا بعد ' + err.delay + ' ثانية.', 'Try again in ' + err.delay + ' seconds.')
        : t('عدد الطلبات كبير. حاول بعد قليل.', 'Too many requests. Try again shortly.');
    if (err.status === 401)
      return t(
        'الجلسة انتهت أو تغيّرت. سجّل الدخول من جديد.',
        'Your session changed or expired. Sign in again.'
      );
    if (err.status === 409 && view === 'signup')
      return t('اسم المستخدم محجوز. اختر اسمًا آخر.', 'Username already in use. Choose another.');
    if (err.status === 400 && ['signup', 'login', 'password'].includes(view))
      return t(
        'راجع الاسم واستخدم كلمة مرور جديدة وغير شائعة من ١٥ حرفًا على الأقل.',
        'Check your name and choose a new, uncommon password of at least 15 characters.'
      );
    if (err.status === 400)
      return t('راجع النص أو الموعد ثم أعد المحاولة.', 'Check your text or date and try again.');
    if (err.status === 404)
      return t('هذا العنصر لم يعد متاحًا. حدّث القائمة.', 'This item is unavailable. Refresh the list.');
    if (err.status === 409)
      return t(
        'تغيّرت حالة الجلسة. أعد فتح السجل قبل المتابعة.',
        'Session state changed. Open history before continuing.'
      );
    if (err.message === 'INVALID_FILE')
      return view === 'workspace'
        ? t(
            'اختر نص UTF-8 حتى ٨٠٠٠ حرف و١٦ كيلوبايت.',
            'Select a UTF-8 file up to 8,000 characters and 16 KB.'
          )
        : t('اختر ملف نص UTF-8 حتى ٤٠٠٠ حرف.', 'Choose a UTF-8 text file of up to 4,000 characters.');
    return t(
      'تعذّر الوصول إلى أورينت. تأكد من تشغيل المحرك المحلي.',
      'Could not reach ORIENT. Check that the local runtime is running.'
    );
  }
  // Only allowlisted read/navigation and Today intents survive a busy operation. Keep
  // one intent, with the destination the user actually saw, not a mutable
  // offset/cursor to be interpreted after the running operation completes.
  function deferRead(action) {
    if (!account || !tag) return;
    let destination;
    switch (action) {
      case 'today':
      case 'history':
        break;
      case 'refresh':
      case 'next':
      case 'prev':
      case 'refresh-lists':
        if (view !== 'today') return;
        destination = action === 'next' ? offset + 20 : action === 'prev' ? Math.max(0, offset - 20) : offset;
        break;
      case 'more':
        if (view !== 'history' || !cursor) return;
        destination = cursor;
        break;
      default:
        return;
    }
    pendingIntent = { action, destination, epoch, account, tag };
  }
  const sameSession = (intent) =>
    !!account && intent.epoch === epoch && intent.account === account && intent.tag === tag;
  const todayIdentity = () => ({ epoch, account, tag, date: localDate() });
  function addIntent(action) {
    if (!account || !tag || view !== 'chat' || !/^today-add:\d+$/.test(action)) return null;
    const row = rows[Number(action.split(':')[1])];
    if (!row || row.kind !== 'plan' || row.saved === localDate()) return null;
    return Object.freeze({ ...todayIdentity(), kind: 'save-day', row, text: row.text, saved: row.saved, conv });
  }
  function checkIntent(position, checked) {
    const entry = checklist[position];
    if (!account || !tag || view !== 'today' || !entry || dayDate !== localDate()) return null;
    return Object.freeze({
      ...todayIdentity(), kind: 'check', id: entry.id, index: entry.index,
      revision: entry.revision, text: entry.text, done: entry.done, checked
    });
  }
  function sameTodayWrite(a, b) {
    if (!a || a.kind !== b.kind || a.date !== b.date || !sameSession(a)) return false;
    return b.kind === 'save-day'
      ? a.row === b.row && a.text === b.text
      : a.id === b.id && a.index === b.index && a.revision === b.revision && a.checked === b.checked;
  }
  function deferTodayWrite(intent) {
    if (!intent || sameTodayWrite(activeTodayWrite, intent)) return;
    pendingIntent = intent;
    notice(t('سنتحقق من آخر طلب بعد انتهاء العملية الحالية.', 'The latest request will be checked after the current operation.'));
  }
  const sameToday = (intent) => sameSession(intent) && localDate() === intent.date && !unknown;
  const addStillCurrent = (intent) =>
    sameToday(intent) && view === 'chat' && conv === intent.conv && rows.includes(intent.row) &&
    intent.row.kind === 'plan' && intent.row.text === intent.text &&
    intent.row.saved === intent.saved && intent.row.saved !== intent.date;
  // Mirror personal-workspace.validCommand('save-day') and
  // personal-day.parseList(input, true) before recognizing a duplicate.
  // Creation permits only unchecked marks; keep exact text, including spaces.
  function newDayTexts(input) {
    if (typeof input !== 'string' || !input.isWellFormed() || input.length > 8000 ||
        !input.trim() || /[\u0000-\u0008\u000b-\u000c\u000e-\u001f\u007f]/u.test(input) ||
        input.includes('\r')) return null;
    const lines = input.split('\n');
    if (lines.length > 250) return null;
    const texts = [];
    for (const line of lines) {
      if (!line.startsWith('☐ ')) return null;
      const text = line.slice('☐ '.length);
      if (!text.trim()) return null;
      texts.push(text);
    }
    return texts;
  }
  const matchingEntry = (intent) => checklist.findIndex(e =>
    e.id === intent.id && e.index === intent.index && e.revision === intent.revision &&
    e.text === intent.text && e.done === intent.done
  );
  const checkStillCurrent = (intent) =>
    sameToday(intent) && view === 'today' && dayDate === intent.date && matchingEntry(intent) >= 0;
  async function runDeferredToday(intent, completed) {
    if (!completed || unknown) {
      return notice(t(
        'لم يتأكد الطلب السابق؛ لم ننفّذ التغيير المؤجل. راجع الحالة قبل إعادة الطلب.',
        'Previous operation not confirmed. The deferred change was not made. Review before trying again.'
      ));
    }
    if (intent.kind === 'save-day') {
      if (!addStillCurrent(intent)) throw problem('DEFERRED_STALE');
      const entries = newDayTexts(intent.text);
      if (!entries) throw problem('INPUT', 400);
      const current = await personal({ kind: 'day', date: intent.date });
      if (!addStillCurrent(intent)) throw problem('DEFERRED_STALE');
      // Match the server's duplicate definition (text sequence, irrespective
      // of completed marks). The authoritative save-day transaction also
      // deduplicates a list saved concurrently after this read.
      if (current.items.some(list =>
        list.entries.length === entries.length && list.entries.every((entry, i) => entry.text === entries[i])
      )) {
        intent.row.saved = intent.date;
        notice(t('القائمة موجودة في اليوم بالفعل.', 'Already in Today.'));
        render();
        return;
      }
      if (current.truncated) throw problem('DEFERRED_STALE');
      return saveToday(intent.row, intent.date, () => addStillCurrent(intent));
    }
    if (!checkStillCurrent(intent)) throw problem('DEFERRED_STALE');
    // A fresh, scoped server read is required before submitting a saved
    // checklist edit. The existing revision CAS still fences a later race.
    await refreshLists();
    render();
    if (!checkStillCurrent(intent)) throw problem('DEFERRED_STALE');
    return setDone(matchingEntry(intent), intent.checked, () => checkStillCurrent(intent));
  }
  async function run(action, write = null) {
    if (running) return;
    running = true;
    activeTodayWrite = write;
    let completed = false;
    root.setAttribute('aria-busy', 'true');
    const trigger = el('send');
    if (trigger) trigger.disabled = true;
    const inputs = [...root.querySelectorAll('textarea, input:not([type="file"])')].filter(
      (x) => !x.disabled && !(view === 'today' && x.type === 'checkbox' && x.dataset.entry !== undefined)
    );
    inputs.forEach((x) => {
      x.disabled = true;
    });
    try {
      completed = (await action()) !== false;
    } catch (err) {
      if (err.status === 401 && account && err.message !== 'BAD_PASSWORD') {
        reset();
        render();
      }
      if (err.message === 'USER_CHAT_INITIALIZATION_REQUIRED') initTag = null;
      const message =
        err.message === 'BAD_PASSWORD'
          ? t('تحقق من بيانات الدخول ثم حاول مرة أخرى.', 'Check your credentials and try again.')
          : failure(err);
      if (el('error')) el('error').textContent = message;
      else notice(message);
    } finally {
      inputs.forEach((x) => {
        x.disabled = false;
      });
      running = false;
      root.setAttribute('aria-busy', 'false');
      if (el('send')) el('send').disabled = !draft.trim() || !!unknown;
      const intent = pendingIntent;
      pendingIntent = activeTodayWrite = null;
      if (intent && sameSession(intent)) {
        if (intent.kind) await run(() => runDeferredToday(intent, completed), intent);
        else await run(() => act(intent.action, intent.destination, true));
      }
    }
  }
  const brand = () => B(account ? 'new' : 'login', mark + titlemark, 'brand');
  const locale = () => B('locale', icon('Globe', 17) + t('EN', 'عربي'), 'quiet');
  const appearance = () => ib('theme', theme === 'dark' ? 'Sun' : 'Moon', t('المظهر', 'Theme'));
  const legal = () =>
    [
      ['terms', t('الشروط', 'Terms')],
      ['privacy', t('الخصوصية', 'Privacy')],
      ['usage', t('سياسة الاستخدام', 'Usage policy')]
    ]
      .map(([a, l]) => B(a, l, 'note'))
      .join('');
  const pass = (id, label, create) =>
    `<label>${label}<input dir="ltr" type="password" id="${id}" maxlength="1024" autocomplete="${create ? 'new-password' : 'current-password'}" ${create ? 'minlength="15"' : ''} required></label>`;
  function accountForm() {
    const create = view === 'signup',
      change = view === 'password';
    const submit = change
      ? t('تغيير كلمة المرور', 'Change password')
      : create
        ? t('إنشاء حساب', 'Create account')
        : t('تسجيل الدخول', 'Log in');
    const title = change
      ? submit
      : create
        ? t('أنشئ حسابك', 'Create your account')
        : t('أهلًا بعودتك', 'Welcome back');
    return `<div class="authwrap"><header class="topbar">${brand()}<div class="cluster">${locale()}${appearance()}${change ? ib('account', 'X', t('رجوع', 'Back')) : ''}</div></header>
 <main class="authmain"><section class="authbox"><div class="signet">${mark}</div><h1>${title}</h1>
 <p class="muted">${create ? t('اختر اسمًا لحسابك على هذا الجهاز.', 'Choose a username for this device.') : change ? t('سيُطلب تسجيل الدخول مجددًا في الجلسات الأخرى.', 'Other sessions will need to sign in again.') : t('سجّل الدخول إلى مساعدك الشخصي على هذا الجهاز.', 'Sign in to your personal assistant on this device.')}</p>
 <form class="stack" id="auth-form">
 ${change ? pass('current', t('كلمة المرور الحالية', 'Current password'), false) : `<label>${t('اسم المستخدم', 'Username')}<input id="username" dir="ltr" minlength="3" maxlength="32" autocomplete="username" required>${create ? '<small>' + t('٣ إلى ٣٢ حرفًا إنجليزيًا أو رقمًا. يُسمح بالمسافة و _ و -', '3–32 Latin letters, digits, spaces, _ or -') + '</small>' : ''}</label>`}
 ${pass('password', change ? t('كلمة مرور جديدة', 'New password') : t('كلمة المرور', 'Password'), create || change)}
 ${create || change ? '<small>' + t('استخدم كلمة مرور غير شائعة من ١٥ حرفًا على الأقل.', 'Use an uncommon password with 15 or more characters.') + '</small>' : ''}
 ${change ? pass('confirm', t('تأكيد كلمة المرور', 'Confirm password'), true) : ''}
 ${create ? '<label class="agree"><input id="consent" type="checkbox" required><span>' + t('قرأت شروط النسخة المحلية وسياسة الخصوصية.', 'I have read the local terms and privacy notice.') + '</span></label>' : ''}
 <p class="error" id="error" role="alert"></p><button type="submit" id="auth-submit" class="primary">${submit}</button></form>
 ${change ? '' : `<p class="switch">${create ? t('لديك حساب؟ ', 'Already registered? ') : t('أول مرة هنا؟ ', 'New here? ')}${B(create ? 'login' : 'signup', create ? t('تسجيل الدخول', 'Log in') : t('أنشئ حسابًا', 'Sign up'), 'textlink')}</p>${B('help', t('تحتاج مساعدة؟', 'Need help?'), 'textlink')}`}
 </section></main><footer class="legalfoot">${legal()}</footer></div>`;
  }
  async function submitAccount() {
    const change = view === 'password',
      password = el('password').value;
    let payload;
    if (change) {
      await validateSession();
      if (el('confirm').value !== password) {
        el('error').textContent = t('كلمتا المرور مختلفتان.', 'Passwords do not match.');
        return;
      }
      payload = { currentPassword: el('current').value, password, confirmPassword: password };
    } else {
      const username = el('username').value.trim();
      if (!/^[A-Za-z0-9_ -]{3,32}$/.test(username) || /^admin$/i.test(username)) {
        el('error').textContent = t(
          'استخدم اسم حساب شخصي بحروف إنجليزية وأرقام.',
          'Enter a personal username using Latin letters and digits.'
        );
        return;
      }
      payload = { username, password };
    }
    try {
      await api(auth + (view === 'signup' ? 'register' : view), payload);
    } catch (err) {
      if (err.status === 401) throw problem('BAD_PASSWORD');
      throw err;
    }
    reset();
    render();
    await connect();
    if (change) notice(t('تغيّرت كلمة المرور.', 'Password changed.'));
  }

  function tools() {
    return {
      chat: ['MessageCircle', t('محادثة', 'Chat'), t('اكتب رسالة للمساعد…', 'Message your assistant…')],
      ask: [
        'Search',
        t('اسأل ملفاتي', 'Ask my files'),
        t('مثلًا، متى موعد الصيانة؟', 'For example, when is the service visit?')
      ],
      plan: [
        'ListChecks',
        t('رتّب يومي', 'Plan my day'),
        t('مثلًا، شراء الخبز، قراءة كتاب، المشي', 'For example, buy bread, read, go for a walk')
      ],
      calendar: ['CalendarClock', t('جهّز موعدًا', 'Add an event'), t('ما اسم الموعد؟', 'Event title')],
      letter: [
        'PenLine',
        t('اكتب رسالة', 'Draft a message'),
        t('اكتب مضمون الرسالة لإضافة التحية والختام…', 'Enter your message to add a greeting and sign-off…')
      ],
      summary: [
        'ScanText',
        t('حلّل نصًا', 'Check text'),
        t('ألصق نصًا لاستخراج أهم الجمل…', 'Paste a text to extract key sentences…')
      ]
    };
  }
  const toolLabel = (k) => icon(tools()[k][0], 17) + tools()[k][1];
  const quick = () =>
    '<div class="quick">' +
    ['ask', 'plan', 'calendar', 'letter']
      .map((k) => B(k, toolLabel(k), 'suggest' + (mode === k ? ' on' : '')))
      .join('') +
    '</div>';
  function composer() {
    const event = mode === 'calendar';
    return `<form class="composer" id="compose">
 <textarea dir="auto" id="prompt" aria-label="${t('رسالتك', 'Your message')}" placeholder="${tools()[mode][2]}" rows="${Math.min(5, 1 + Math.floor(draft.length / 65))}" required maxlength="${event ? 240 : mode === 'ask' ? 300 : 4000}" spellcheck="false">${h(draft)}</textarea>
 ${event ? `<label class="date">${t('التوقيت المحلي · ٣٠ دقيقة', 'Local time · 30 min')}<input id="date" type="datetime-local" required value="${h(when)}"></label>` : ''}
 <div class="toolrow">${ib('file', 'Plus', t('تحميل نص', 'Attach text'), 'attach', 22)}
 ${B('tools', toolLabel(mode) + icon('ChevronDown', 14), 'toolbtn' + (mode === 'chat' ? '' : ' picked'))}
 <span class="flex"></span>${B('help', '<span class="live"></span>' + t('محلي', 'Local'), 'local')}
 <button id="send" aria-label="${t('إرسال', 'Send')}" type="submit" class="send" ${!draft.trim() || unknown ? 'disabled' : ''}>${icon('Send', 19)}</button></div></form>`;
  }
  function receipt(r) {
    if (r.state === 'COMPLETED' && r.answer) return h(r.answer);
    if (r.failureCode === 'LOCAL_MODEL_NOT_READY')
      return t(
        'النموذج المحلي غير جاهز للإجابة. يمكنك استخدام أدوات تنظيم اليوم أو كتابة مسودة.',
        'The local model is not ready. You can use the planner or draft a message.'
      );
    return t('لا توجد إجابة مكتملة لهذه الرسالة.', 'There is no completed answer for this message.');
  }
  function evidence(row, index) {
    if (!row.hits.length)
      return (
        '<p>' +
        t(
          'لم أجد سطرًا يجمع كلمات السؤال. جرّب كلمات أقصر أو راجع ملفاتك.',
          'No line contains all the key words. Try fewer words or review your files.'
        ) +
        '</p>' +
        B('workspace', icon('FolderClosed', 16) + t('مساحتي', 'My files'), 'outline')
      );
    return (
      '<p class="evidence-note">' +
      t('من ملفاتك المحفوظة', 'From your saved files') +
      '</p><div class="evidence">' +
      row.hits
        .map((hit, i) =>
          B(
            'cite:' + index + ':' + i,
            `<span class="source-meta">${icon('FileText', 16)}${wrap(hit.title)}<small>${t('سطر ', 'Line ')}${h(hit.line)}</small></span>
          <span class="source-text" dir="auto">${hit.offset ? '…' : ''}${h(hit.excerpt)}${hit.clipped ? t('  (مقتطف)', '  (excerpt)') : ''}</span>
          <span class="source-link">${t('افتح السطر في الملف', 'View in file')}${icon('Search', 14)}</span>`,
            'source-card'
          )
        )
        .join('') +
      '</div>'
    );
  }

  async function openSource(hit) {
    const item = (await personal({ kind: 'file', id: hit.id })).item;
    const text = item.input.replace(/\r\n?/gu, '\n');
    const lines = text.split('\n');
    if (
      item.revision !== hit.revision ||
      lines[hit.line - 1]?.slice(hit.offset, hit.offset + hit.excerpt.length) !== hit.excerpt
    )
      return notice(
        t(
          'اتغيّر المصدر. ابحث مرة أخرى للاطّلاع على النسخة الحالية.',
          'Source changed. Search again for the current version.'
        )
      );
    const start = lines.slice(0, hit.line - 1).reduce((n, line) => n + line.length + 1, 0) + hit.offset;
    editor(item);
    const field = el('file-body');
    field.focus();
    field.setSelectionRange(start, start + hit.excerpt.length);
  }
  function result(r, index) {
    const header = `<div class="userbubble" dir="auto">${h(r.input)}</div><div class="assistant"><div class="author">${mark}${titlemark}</div>`;
    if (r.kind === 'ask') return header + evidence(r, index) + '</div>';
    if (r.kind === 'chat')
      return (
        header +
        `<p class="reply" dir="auto">${receipt(r)}</p>${r.state === 'COMPLETED' ? '' : quick()}</div>`
      );
    const event = r.kind === 'calendar';
    const details = event
      ? t(
          'راجع الموعد ثم افتح الملف في تقويمك لتأكيد إضافته.',
          'Review the event, then open the file in your calendar to add it.'
        )
      : r.kind === 'letter'
        ? t('هذه مسودة. لم تُرسَل إلى أحد.', 'Draft prepared. Nothing was sent.')
        : r.kind === 'summary'
          ? t(
              'عدد الكلمات وأبرز الجمل كما وردت في النص.',
              'Word count and selected sentences from your text.'
            )
          : t(
              'اختر «أضف إلى اليوم» لحفظ القائمة في مساحتك ومتابعتها من أجهزتك.',
              'Add to Today to save this list for your connected devices.'
            );
    return (
      header +
      `<p>${details}</p><article class="result"><div class="resulttop"><span>${toolLabel(r.kind)}</span><small>${t('للمراجعة', 'Review')}</small></div>
 <div class="content" dir="auto">${event ? h(r.input) + '\n' + h(new Date(r.start).toLocaleString(t('ar-EG', 'en-GB'))) : h(r.text)}</div>
 <div class="actions">${r.kind === 'plan' ? (r.saved === localDate() ? B('today', icon('Check', 16) + t('عرض اليوم', 'Open Today'), 'outline') : B('today-add:' + index, t('أضف إلى اليوم', 'Add to Today'), 'primary')) : ''}
 ${B('download:' + index, icon('FileDown', 16) + (event ? t('تنزيل الموعد', 'Download event') : t('تنزيل', 'Download')), event ? 'primary' : 'outline')}
 ${B('store:' + index, icon('FolderClosed', 16) + t('حفظ', 'Save'), 'outline')}${B('edit:' + index, t('تعديل', 'Edit'), 'quiet')}${event ? '' : ib('copy:' + index, 'Copy', t('نسخ', 'Copy'), 'copy', 17)}</div></article></div>`
    );
  }
  function chat() {
    const note =
      mode === 'ask'
        ? t(
            'بحث محلي في نصوص ملفاتك. لا يُحفظ السؤال في السجل.',
            'Local file search. Your question stays out of chat history.'
          )
        : mode === 'chat'
          ? t(
              'يحفظ المحرك رسائل المحادثة محليًا. النموذج غير جاهز.',
              'Chat messages are stored locally. Model unavailable.'
            )
          : t('تُجهَّز المسودة محليًا من دون تنفيذ أي إجراء.', 'Drafted locally. No action is taken.');
    const text = `<div class="noteline">${B('privacy', note, 'note')}</div>`;
    if (!rows.length && !unknown)
      return `<div class="start"><section class="centerbox"><div class="signet">${mark}</div>
 <h1>${t('بماذا نبدأ اليوم؟', 'Where shall we start?')}</h1>${composer()}${quick()}</section></div>${text}`;
    return `<div class="thread"><div class="col">
 ${truncated ? '<p class="hint">' + t('آخر ٥٠ رسالة من المحرك.', 'Showing the latest 50 turns.') + '</p>' : ''}
 ${rows.map(result).join('')}
 ${unknown ? '<div class="stack"><p>' + t('لم أتأكد من حفظ الرسالة. تحقق من حالتها قبل المتابعة.', 'Message delivery is uncertain. Check its status before continuing.') + '</p>' + B('lookup', t('تحقق من الحالة', 'Check status'), 'outline') + '</div>' : ''}
 </div></div><div class="composerfoot"><div class="col">${composer()}</div></div>${text}`;
  }
  function resetChat() {
    unknown = null;
    draft = when = '';
    mode = 'chat';
    conv = null;
    rows = [];
    view = 'chat';
    truncated = false;
  }
  function finishTurn(input, turn) {
    conv = turn.conversationId;
    rows.push({ kind: 'chat', input, ...turn });
    rows = rows.slice(-50);
    unknown = null;
    draft = when = '';
    view = 'chat';
    render();
  }
  async function submitChat() {
    const input = draft.trim();
    if (!input || unknown) return;
    const intent = mode === 'chat' ? localIntent(input) : null;
    if (mode !== 'chat' || intent) {
      if ((intent?.kind ?? mode) === 'ask') {
        const question = intent?.input ?? input;
        if (question.length > 300)
          return notice(t('اختصر سؤالك إلى ٣٠٠ حرف.', 'Use up to 300 characters for your question.'));
        const { hits } = await personal({ kind: 'ask', input: question });
        rows = [...rows, { kind: 'ask', input: question, hits }].slice(-50);
        draft = when = '';
        render();
        return;
      }
      const event = mode === 'calendar';
      if (input.length > (event ? 240 : 4000)) throw problem('INPUT', 400);
      const body = {
        kind: intent?.kind ?? mode,
        input: intent?.input ?? input,
        ...(event ? { start: new Date(when).toISOString() } : { lang })
      };
      const result = await personal(body);
      rows.push({ ...body, localTime: when, text: result.text });
      rows = rows.slice(-50);
      draft = when = '';
      render();
      return;
    }
    await initialize();
    const kind = conv ? 'append' : 'create';
    const ticket = await api(base + '/tickets', conv ? { kind, conversationId: conv } : { kind }, proof());
    try {
      const turn = await api(base + '/turns', { kind, input, ticket: ticket.ticket }, proof());
      await validateSession();
      if (turn.requestId !== ticket.requestId || turn.conversationId !== ticket.conversationId)
        throw problem('RECEIPT');
      finishTurn(input, turn);
    } catch (err) {
      if (!err.status || err.status >= 500) {
        unknown = { input, conversationId: ticket.conversationId, requestId: ticket.requestId };
        draft = '';
        render();
        return;
      }
      throw err;
    }
  }
  async function lookup() {
    const u = unknown;
    if (!u) return;
    await validateSession();
    const turn = await api(
      base +
        '/conversations/' +
        encodeURIComponent(u.conversationId) +
        '/requests/' +
        encodeURIComponent(u.requestId),
      undefined,
      proof()
    );
    await validateSession();
    if (turn.conversationId === u.conversationId && ['COMPLETED', 'FAILED', 'CANCELLED'].includes(turn.state))
      finishTurn(u.input, turn);
    else
      notice(
        t('لم يتأكد الحفظ بعد. لم نُعد إرسال الرسالة.', 'No confirmed receipt. The message was not resent.')
      );
  }
  async function historyPage(next = false, pageCursor = cursor) {
    const page = await personal({ kind: 'history', ...(next && pageCursor ? { cursor: pageCursor } : {}) });
    chats = page.items.slice().sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    cursor = page.nextCursor;
    view = 'history';
    render();
  }
  async function openChat(id) {
    const chat = await personal({ kind: 'open', conversationId: id });
    resetChat();
    conv = id;
    truncated = chat.truncated;
    rows = chat.turns.map((turn) => ({ ...turn, kind: 'chat' }));
    render();
  }
  function localDate() {
    const d = new Date();
    return [
      String(d.getFullYear()),
      String(d.getMonth() + 1).padStart(2, '0'),
      String(d.getDate()).padStart(2, '0')
    ].join('-');
  }
  async function refreshLists() {
    const date = localDate();
    const data = await personal({ kind: 'day', date });
    dayDate = date;
    limited = data.truncated;
    checklist = data.items.flatMap(({ id, revision, entries }) =>
      entries.map((e, index) => ({ ...e, id, revision, index }))
    );
  }
  async function setDone(position, checked, beforeSend) {
    const entry = checklist[position];
    if (!entry) return false;
    if (dayDate !== localDate()) {
      await refreshLists();
      render();
      notice(
        t('بدأ يوم جديد. افتح قائمة أمس من ملفاتك.', 'A new day started. Open yesterday’s list from Files.')
      );
      return false;
    }
    try {
      const result = await personal({
        kind: 'check',
        id: entry.id,
        revision: String(entry.revision),
        index: String(entry.index),
        checked: checked ? '1' : '0'
      }, beforeSend);
      for (const e of checklist) if (e.id === entry.id) e.revision = result.revision;
      entry.done = checked;
      const field = root.querySelector('[data-entry="' + position + '"]');
      if (field) field.checked = checked;
      const count = checklist.filter((e) => e.done).length;
      el('day-count').dataset.completed = String(count);
      el('day-count').textContent = progressText(count);
      el('day-progress').value = count;
    } catch (err) {
      if (err.status === 409 || err.status === 404) {
        try {
          await refreshLists();
        } finally {
          render();
        }
        notice(
          t(
            'اتغيّرت القائمة على جهاز آخر. عرضنا آخر نسخة من غير ما نستبدلها.',
            'List changed elsewhere. Showing the latest copy without overwriting it.'
          )
        );
        return false;
      }
      render();
      if (err.message !== 'DEFERRED_STALE' && (!err.status || err.status >= 500)) {
        notice(
          t(
            'تأكيد الحفظ غير متاح. حدّث القائمة قبل المحاولة مرة أخرى.',
            'Update not confirmed. Refresh before trying again.'
          )
        );
        return false;
      }
      throw err;
    }
  }
  const progressText = (n) =>
    t('أنجزت ' + n + ' من ' + checklist.length, n + ' of ' + checklist.length + ' complete');
  async function todayPage(start = 0) {
    await validateSession();
    let page, delay;
    try {
      page = await api('/user/chat/tasks?limit=20&offset=' + start, undefined, {
        'X-Orient-User-Chat-Session': taskTag
      });
    } catch (err) {
      if (err.status !== 429) throw err;
      delay = err.delay;
    }
    await validateSession();
    await refreshLists();
    taskNotice = page ? '' : failure(problem('TASK_LIMIT', 429, delay));
    tasks = page?.items ?? [];
    total = page?.page.total ?? 0;
    offset = page ? start : 0;
    view = 'today';
    render();
  }
  function taskLabel(status) {
    const labels = {
      awaiting_approval: [
        'بانتظار الموافقة',
        'Waiting for approval',
        'قرار المالك مطلوب للمتابعة.',
        'Requires the owner’s decision.'
      ],
      approved_waiting_resume: [
        'تمت الموافقة، بانتظار الاستئناف',
        'Approved, waiting for resume',
        'حدّث الحالة لمتابعة التنفيذ.',
        'Refresh to follow progress.'
      ],
      recovery_blocked: [
        'تعذّر الاستئناف',
        'Recovery blocked',
        'اطلب من المالك مراجعة المهمة قبل إعادة المحاولة.',
        'Ask the owner to review the task before retrying.'
      ],
      approval_expired: [
        'انتهت مهلة الموافقة',
        'Approval expired',
        'تواصل مع المالك لمراجعتها.',
        'Contact the owner for review.'
      ],
      approval_rejected: ['رُفضت الموافقة', 'Approval declined'],
      running: ['قيد التنفيذ', 'Running'],
      cancelled: ['أُلغيت', 'Cancelled'],
      failed: ['لم تكتمل', 'Failed'],
      completed: ['اكتملت', 'Completed'],
      created: ['تم الإنشاء', 'Created'],
      queued: ['في الانتظار', 'Queued'],
      paused: ['متوقفة مؤقتًا', 'Paused'],
      pending: ['معلّقة', 'Pending'],
      cancellation_requested: ['طُلب الإلغاء', 'Cancellation requested']
    };
    const [ar, en, hint, detail] = labels[status] || [
      'الحالة غير متاحة',
      'Status unavailable',
      'يمكنك تحديث الحالة لاحقًا.',
      'Try refreshing later.'
    ];
    return '<b>' + t(ar, en) + '</b>' + (hint ? '<small>' + t(hint, detail) + '</small>' : '');
  }
  function today() {
    const done = checklist.filter((e) => e.done).length;
    const note = t(
      'يُحفظ تقدّمك في ملفاتك على المحرك. حدّث القائمة لرؤية تغييرات جهاز آخر.',
      'Progress is saved to your files. Refresh to see changes from another device.'
    );
    return `<section class="inner"><div class="bar"><h1>${t('اليوم', 'Today')}</h1>${ib('refresh-lists', 'RefreshCw', t('تحديث القائمة', 'Refresh checklist'))}</div>
 <p class="muted">${note}</p>
 ${checklist.length ? `<div class="daily-progress"><div class="bar"><b id="day-count" data-completed="${done}" aria-live="polite">${progressText(done)}</b><bdi>${h(dayDate)}</bdi></div><progress id="day-progress" value="${done}" max="${checklist.length}" aria-labelledby="day-count"></progress></div>` : ''}
 ${limited ? '<p>' + t('افتح بقية القوائم من «مساحتي».', 'Open the remaining lists from Files.') + '</p>' : ''}
 <div class="taskset">${checklist.map((r, i) => `<div class="task"><label><input type="checkbox" data-entry="${i}" ${r.done ? 'checked' : ''}><span dir="auto">${h(r.text)}</span></label></div>`).join('')}
 <div class="actions">${B('plan', icon('Plus', 17) + t('جهّز قائمة', 'Plan a list'), 'outline')}</div></div>
 <div class="bar"><h2>${t('مهام المحرك', 'Runtime tasks')}</h2>${ib('refresh', 'RefreshCw', t('تحديث الحالة', 'Refresh status'))}</div>
 ${tasks.length ? tasks.map((item) => `<article class="task-status"><div>${taskLabel(item.status)}</div><small>${h(item.updatedAt ? dateShort(item.updatedAt) : '')}</small><details><summary>${t('رقم المهمة', 'Task ID')}</summary>${wrap(item.id)}</details></article>`).join('') : '<p class="empty">' + (h(taskNotice) || t('لا توجد مهام لعرضها.', 'No runtime tasks to display.')) + '</p>'}
 <div class="actions">${offset ? B('prev', t('السابق', 'Previous'), 'outline') : ''}${offset + 20 < total && offset < 10000 ? B('next', t('التالي', 'Next'), 'outline') : ''}</div></section>`;
  }
  function history() {
    return `<section class="inner"><h1>${t('سجل المحادثات', 'Chat history')}</h1><p class="muted">${t('رسائل المحادثة المحفوظة على جهازك. المسودات المؤقتة منفصلة.', 'Chat messages stored on this device. Temporary drafts are separate.')}</p>
 <div class="list">${chats.length ? chats.map((item, i) => `<div class="listrow">${B('open:' + h(item.id), icon('MessageSquare') + t('محادثة · ', 'Conversation · ') + h(item.turnCount) + t(' رسائل', ' messages') + '<small>' + h(dateShort(item.updatedAt)) + '</small>', 'flat')}</div>`).join('') : '<p class="empty">' + t('لا توجد محادثات محفوظة.', 'No saved conversations.') + '</p>'}</div><div class="actions">${cursor ? B('more', t('الصفحة التالية', 'Next page'), 'outline') : ''}${B('history', t('تحديث', 'Refresh'), 'quiet')}</div></section>`;
  }

  function prefs() {
    return `<div class="inner prefs"><h1>${t('حسابي', 'My account')}</h1>
 <section><div class="settingrow"><span class="userline"><span class="avatar">${h(account[0])}</span>${wrap(account)}</span>${B('logout', icon('LogOut', 17) + t('خروج', 'Sign out'), 'outline')}</div>
 ${B('password', icon('KeyRound') + t('تغيير كلمة المرور', 'Change password'), 'flat')}</section>
 <section><h2>${t('التفضيلات', 'Preferences')}</h2>${B('theme', icon(theme === 'dark' ? 'Sun' : 'Moon') + t('تغيير المظهر', 'Switch theme'), 'flat')}${B('locale', icon('Languages') + t('English', 'العربية'), 'flat')}</section>
 <section><h2>${t('عن أورينت', 'About ORIENT')}</h2>${helpLinks()}<div class="actions">${legal()}</div></section></div>`;
  }
  const helpLinks = () =>
    B('install', icon('MonitorSmartphone') + t('تثبيت التطبيق', 'Install app'), 'flat') +
    B('help', icon('CircleHelp') + t('مركز المساعدة', 'Help centre'), 'flat');
  function shell() {
    const tabs = [
      ['chat', 'MessageCircle', t('المساعد', 'Assistant')],
      ['today', 'CalendarDays', t('اليوم', 'Today')],
      ['workspace', 'FolderClosed', t('مساحتي', 'Files')],
      ['history', 'MessagesSquare', t('السجل', 'History')],
      ['account', 'CircleUserRound', t('حسابي', 'Account')]
    ];
    const navigation = (bottom = false) =>
      tabs
        .map(([a, i, label]) =>
          B(
            a,
            icon(i) + label,
            (bottom ? 'tab' : 'flat') + (view === a ? ' selected' : ''),
            view === a ? 'aria-current="page"' : ''
          )
        )
        .join('');
    const side = `<aside class="sidebar"><div class="bar">${brand()}${ib('new', 'SquarePen', t('محادثة جديدة', 'New chat'))}</div>
 <div class="rail">${navigation()}<div class="railtitle">${t('أدوات سريعة', 'Quick tools')}</div>${['ask', 'plan', 'letter', 'calendar', 'summary'].map((k) => B(k, toolLabel(k), 'flat')).join('')}</div>
 <div class="railfoot">${helpLinks()}${B('account', '<span class="avatar">' + h(account[0]) + '</span>' + wrap(account) + icon('Settings', 18), 'flat userline')}</div></aside>`;
    const title = `<header class="apphead"><div class="cluster">${ib('menu', 'Menu', t('القائمة', 'Menu'), 'mobile')}${B('tools', titlemark + icon('ChevronDown', 15), 'wordMenu')}</div><div class="cluster">${locale()}${appearance()}${ib('new', 'SquarePen', t('محادثة جديدة', 'New chat'))}</div></header>`;
    return `<div class="app">${side}<main class="stage ${view === 'chat' ? 'work' : ''}">${title}${{ history, today, workspace, account: prefs, chat }[view]()}<nav class="bottom">${navigation(true)}</nav></main></div>`;
  }
  function render() {
    D.documentElement.lang = lang;
    D.documentElement.dir = t('rtl', 'ltr');
    D.documentElement.dataset.theme = theme;
    root.innerHTML = account && view !== 'password' ? shell() : accountForm();
    if (view === 'workspace' && !editing) filterLibrary();
    const thread = root.querySelector('.thread');
    if (thread) thread.scrollTop = thread.scrollHeight;
  }
  function showInfo(key) {
    const content = {
      terms: [
        t('شروط الاستخدام', 'Terms of use'),
        t(
          'هذه نسخة تطوير مستقلة من أورينت. استخدم حسابك الشخصي على جهاز تثق به. تظل مسؤولًا عن مراجعة المسودات قبل استخدامها.',
          'This is an independent development build of ORIENT. Use a personal account on a trusted device. Review drafts before using them.'
        ),
        t(
          'تتطلب الجلسة تشغيل المحرك على الجهاز نفسه. قد تتوقف الخدمة عند إغلاقه. احتفظ بنسخة من الملفات المهمة.',
          'The runtime must be running on this device. Closing it can interrupt your session. Keep a copy of important files.'
        )
      ],
      privacy: [
        t('الخصوصية', 'Privacy'),
        t(
          'يحفظ المحرك اسم المستخدم وبصمة كلمة المرور وسجل المحادثات على هذا الجهاز. قد يظل نص السؤال محفوظًا حتى عند تعذّر الإجابة. تسجيل الخروج ينهي الجلسة ولا يحذف المحادثات.',
          'The runtime stores your username, a password hash and chat history on this device. Even unanswered messages may be stored. Signing out ends your session and keeps the history.'
        ),
        t(
          'يستخدم الدخول ملف ارتباط للجلسة. تُقرأ الملفات النصية في الصفحة ويصل النص للمحرك عند الإرسال. المسودات مؤقتة. الملفات التي تحفظها صراحة تبقى على قرص المحرك حتى تحذفها، ولا تُشفّر على مستوى التطبيق. قد يسجل المحرك نشاط الوصول والمصادقة محليًا.',
          'Sign-in uses a session cookie. Text files are read in the page and text reaches the runtime on submission. Drafts are temporary. Saved workspace files remain on disk until deleted and are not encrypted by this app. Access and authentication activity may be logged locally.'
        )
      ],
      usage: [
        t('سياسة الاستخدام', 'Usage policy'),
        t(
          'استخدم محتوى تملك حق معالجته. تجنّب أسرار الدخول والبيانات الحساسة للآخرين. يُمنع انتحال الهوية أو محاولة تجاوز صلاحيات الحساب.',
          'Only use content you have permission to process. Avoid credentials and sensitive information about others. Do not impersonate people or bypass account controls.'
        ),
        t(
          'يعرض «اسأل ملفاتي» مقتطفات حرفية من ملفات الحساب. تُحفظ قوائم اليوم كملفات نصية. راجع المخرجات والتوقيت قبل الحفظ أو المشاركة. إدارة الموافقات والتنفيذ من صلاحيات المالك.',
          'Ask my files shows exact excerpts from this account. Today lists are saved as text files. Check content and time before saving or sharing. Approvals and execution controls belong to the owner.'
        )
      ],
      help: [
        t('مركز المساعدة', 'Help centre'),
        t(
          'اختر «اسأل ملفاتي» للبحث بكلمات موجودة في السطر نفسه. اضغط على المقتطف لفتح مصدره. قوائم اليوم تُحفظ باسم ORIENT وتاريخ الجهاز. إعادة تسمية الملف تُخرجه من اليوم. استخدم اسم مستخدم محليًا. لا يتوفر استرجاع كلمة المرور بالبريد في هذه النسخة. لتغييرها، افتح «حسابي» وأدخل كلمة المرور الحالية.',
          'Ask my files looks for words together on one line. Open an excerpt to see its source. Today lists use ORIENT and your device date. Renaming the file removes it from Today. Use a local username. Email recovery is unavailable in this build. To change a password, open Account and enter the current password.'
        ),
        t(
          'اختر «رتّب يومي» وافصل المهام بفاصلة. استخدم علامة الجمع لتحميل نص قصير. تتوفر أدوات محلية محددة، والنموذج العام غير جاهز.',
          'Choose Plan my day and separate tasks with commas. Use the plus button for a short text file. Local formatting tools are available. The general model is not ready.'
        )
      ],
      install: [
        t('تثبيت أورينت', 'Install ORIENT'),
        t(
          'إن ظهر خيار التثبيت، استخدمه أو افتح قائمة المتصفح واختر تثبيت التطبيق أو إضافة إلى الشاشة الرئيسية.',
          'Use the install option when available, or open the browser menu and choose Install app or Add to Home Screen.'
        ),
        t(
          'هذا اختصار لواجهة الويب. يلزم تشغيل المحرك على نفس الجهاز. لا ينقل التثبيت المحرك من الكمبيوتر إلى الهاتف.',
          'This opens the web interface. The runtime must run on the same device. Installation does not transfer the runtime from your computer to your phone.'
        )
      ]
    };
    const [title, ...paragraphs] = content[key];
    show(
      title,
      paragraphs.map((p) => '<p>' + p + '</p>').join('') +
        (key === 'install' && installEvent
          ? B('install-now', t('تثبيت', 'Install'), 'primary')
          : ['terms', 'privacy', 'usage'].includes(key)
            ? '<small>' +
              t('مسودة للنسخة المحلية · ٢٦ ديسمبر ٢٠٢٦', 'Local draft · 26 December 2026') +
              '</small>'
            : '')
    );
  }
  async function saveToday(row, date = localDate(), beforeSend) {
    if (!row || row.kind !== 'plan' || row.saved === date) return false;
    if (row.text.length > 8000 || row.text.split('\n').length > 250) {
      notice(t(
        'قسّم القائمة إلى أقل من ٢٥٠ بندًا و٨٠٠٠ حرف.',
        'Split into lists with up to 250 entries and 8,000 characters.'
      ));
      return false;
    }
    const data = await personal({ kind: 'save-day', date, input: row.text }, beforeSend);
    row.saved = date;
    notice(
      data.duplicate
        ? t('القائمة موجودة في اليوم بالفعل.', 'Already in Today.')
        : t('حُفظت القائمة في اليوم ومساحة عملك.', 'Saved to Today and Files.')
    );
    render();
  }
  async function act(action, destination, deferred = false) {
    // A deferred read must not silently hide the preceding write's outcome.
    if (!deferred) {
      clearTimeout(timer);
      el('toast').classList.remove('show');
    }
    const [key, param, sub] = action.split(':');
    const row = rows[Number(param)];
    if (key !== 'close' && box.open) box.close();
    if (
      editing?.dirty &&
      [
        'chat',
        'new',
        'today',
        'account',
        'workspace',
        'history',
        'plan',
        'calendar',
        'summary',
        'ask',
        'letter',
        'mode',
        'use-file'
      ].includes(key)
    ) {
      if (!confirm(t('مغادرة المحرر دون حفظ التعديلات؟', 'Leave without saving these changes?'))) return;
      editing.dirty = false;
    }
    if (['terms', 'privacy', 'usage', 'help', 'install'].includes(key)) return showInfo(key);
    if ((Object.hasOwn(tools(), key) && key !== 'chat') || key === 'mode') {
      mode = param || key;
      view = 'chat';
      render();
      el('prompt').focus();
      return;
    }
    switch (key) {
      case 'close':
        box.close();
        return;
      case 'login':
      case 'signup':
      case 'password':
      case 'account':
      case 'chat':
        view = key;
        break;
      case 'new':
        editing = null;
        resetChat();
        break;
      case 'theme':
        theme = theme === 'light' ? 'dark' : 'light';
        break;
      case 'locale':
        lang = t('en', 'ar');
        break;
      case 'menu':
        return show(
          t('القائمة', 'Menu'),
          '<div class="menulist">' +
            B('new', icon('SquarePen') + t('محادثة جديدة', 'New chat'), 'flat') +
            B('today', icon('CalendarDays') + t('اليوم', 'Today'), 'flat') +
            B('workspace', icon('FolderClosed') + t('مساحة عملي', 'My workspace'), 'flat') +
            B('history', icon('MessagesSquare') + t('السجل', 'History'), 'flat') +
            B('account', icon('Settings') + t('حسابي', 'Account'), 'flat') +
            '<hr>' +
            helpLinks() +
            '</div>'
        );
      case 'tools':
        return show(
          t('أدوات المساعد', 'Assistant tools'),
          '<div class="menulist">' +
            Object.keys(tools())
              .map((k) => B('mode:' + k, toolLabel(k) + (mode === k ? icon('Check', 16) : ''), 'flat'))
              .join('') +
            '</div>'
        );
      case 'workspace':
        return showWorkspace();
      case 'write':
        return editor();
      case 'import':
        el('picker').click();
        return;
      case 'store':
        return editor({
          title: tools()[row.kind][1],
          input: row.kind === 'calendar' ? row.input + '\n' + row.start : row.text
        });
      case 'cite':
        return openSource(row.hits[Number(sub)]);
      case 'refresh-lists':
        // A queued checklist refresh belongs to the Today view it came from.
        if (destination !== undefined && view !== 'today') return todayPage(destination);
        await refreshLists();
        break;
      case 'read':
        return editor((await personal({ kind: 'file', id: param })).item);
      case 'file-download':
        download(editing.input, 'text/plain;charset=utf-8', 'ORIENT-workspace.txt');
        return;
      case 'use-file':
        draft = editing.input;
        mode = 'summary';
        editing = null;
        view = 'chat';
        break;
      case 'save-copy':
        return saveFile(true);
      case 'remove':
        return show(
          t('حذف الملف؟', 'Delete file?'),
          '<p>' +
            wrap(editing.title) +
            '</p><p>' +
            t(
              'سيُحذف من الحساب على هذا المحرك. لا يمكن التراجع عن الحذف.',
              'This removes the file from your account on this runtime. This cannot be undone.'
            ) +
            '</p><div class="actions">' +
            B('confirm-remove', t('حذف', 'Delete'), 'primary') +
            B('close', t('إلغاء', 'Cancel'), 'outline') +
            '</div>'
        );
      case 'confirm-remove':
        await personal({ kind: 'remove', ...selectedFile() });
        return showWorkspace();
      case 'history':
        return historyPage();
      case 'more':
        return historyPage(true, destination);
      case 'open':
        return openChat(param);
      case 'today':
        return todayPage();
      case 'refresh':
        return todayPage(destination ?? offset);
      case 'next':
        return todayPage(destination ?? offset + 20);
      case 'prev':
        return todayPage(destination ?? Math.max(0, offset - 20));
      case 'lookup':
        return lookup();
      case 'file':
        el('picker').click();
        return;
      case 'edit':
        mode = row.kind;
        draft = row.input;
        when = row.localTime || '';
        render();
        el('prompt').focus();
        return;
      case 'copy':
        await navigator.clipboard.writeText(row.text);
        notice(t('نُسخ النص.', 'Text copied.'));
        return;
      case 'today-add':
        return saveToday(row);
      case 'download': {
        const event = row.kind === 'calendar';
        download(
          row.text,
          event ? 'text/calendar;charset=utf-8' : 'text/plain;charset=utf-8',
          event ? 'ORIENT.ics' : 'ORIENT.txt'
        );
        return;
      }
      case 'install-now':
        if (installEvent) {
          await installEvent.prompt();
          installEvent = null;
        }
        return;
      case 'logout':
        await validateSession();
        await api(auth + 'logout', {});
        reset();
        break;
      default:
        return;
    }
    render();
  }
  D.addEventListener('click', (e) => {
    const button = e.target.closest('[data-do]');
    if (button) {
      e.preventDefault();
      const action = button.dataset.do;
      const write = addIntent(action);
      if (running) {
        if (write) deferTodayWrite(write);
        else deferRead(action);
      } else void run(() => act(action), write);
    }
  });
  D.addEventListener('submit', (e) => {
    e.preventDefault();
    if (e.target.id === 'editor') void run(() => saveFile());
    if (e.target.id === 'compose') void run(submitChat);
    if (e.target.id === 'auth-form') void run(submitAccount);
  });
  D.addEventListener('input', (e) => {
    if (e.target.id === 'file-search') {
      filterText = e.target.value;
      filterLibrary();
      return;
    }
    if (e.target.id === 'file-title' || e.target.id === 'file-body') {
      editing.title = el('file-title').value;
      editing.input = el('file-body').value;
      editing.dirty = true;
      el('file-count').textContent = editing.input.length + ' / 8000';
      D.querySelector('[data-do="use-file"]').disabled = editing.input.length > 4000 || !editing.input.trim();
      return;
    }
    if (e.target.id === 'prompt') {
      draft = e.target.value;
      el('send').disabled = running || !draft.trim() || !!unknown;
      e.target.rows = 1;
      e.target.rows = Math.min(5, Math.max(1, Math.floor(e.target.scrollHeight / 30)));
    } else if (e.target.id === 'date') when = e.target.value;
    else if (e.target.dataset.entry !== undefined) {
      const position = Number(e.target.dataset.entry),
        checked = e.target.checked;
      const intent = checkIntent(position, checked);
      if (running) {
        // The DOM must continue to show confirmed state until a queued edit
        // actually succeeds. Never silently display an unsaved check mark.
        const entry = checklist[position];
        if (entry) e.target.checked = entry.done;
        if (intent) deferTodayWrite(intent);
        else if (entry) notice(failure(problem('DEFERRED_STALE')));
      } else void run(() => setDone(position, checked), intent);
    }
  });
  D.addEventListener('keydown', (e) => {
    if (
      e.target.id === 'prompt' &&
      e.key === 'Enter' &&
      !e.shiftKey &&
      !e.isComposing &&
      !matchMedia('(pointer:coarse)').matches
    ) {
      e.preventDefault();
      el('compose').requestSubmit();
    }
  });
  el('picker').addEventListener(
    'change',
    () =>
      void run(async () => {
        const file = el('picker').files[0];
        el('picker').value = '';
        if (!file || !account) return;
        if (file.size > 16000 || !/\.(txt|md)$/i.test(file.name)) throw problem('INVALID_FILE');
        let text;
        try {
          text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
        } catch {
          throw problem('INVALID_FILE');
        }
        if (!text.trim() || text.length > (view === 'workspace' ? 8000 : 4000) || text.includes('\0'))
          throw problem('INVALID_FILE');
        if (view === 'workspace')
          return editor({ title: Array.from(file.name).slice(0, 80).join(''), input: text });
        if (
          draft.trim() &&
          !confirm(t('استبدال النص الحالي بمحتوى الملف؟', 'Replace current text with this file?'))
        )
          return;
        draft = text;
        mode = 'summary';
        render();
        el('prompt').focus();
      })
  );
  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    installEvent = event;
  });
  window.addEventListener('beforeunload', (event) => {
    if (view === 'workspace' && editing?.dirty) {
      event.preventDefault();
      event.returnValue = '';
    }
  });
  window.addEventListener('pagehide', () => {
    D.body.hidden = true;
    reset();
  });
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) location.reload();
  });
  D.addEventListener('visibilitychange', async () => {
    if (D.hidden) {
      D.body.hidden = true;
      if (box.open) box.close();
      return;
    }
    const generation = epoch;
    try {
      if (account) await validateSession();
    } catch {
      if (generation === epoch) {
        reset();
        render();
      }
    } finally {
      if (!D.hidden) D.body.hidden = false;
    }
  });
  void run(async () => {
    try {
      await connect();
    } catch (e) {
      render();
      if (e.status !== 401) notice(failure(e));
    }
  });
})();
