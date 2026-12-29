'use strict';

(() => {
  const $ = id => document.getElementById(id);
  const state = { selectedId: null, cursorOffset: 0, total: 0, pendingKey: null, pendingGoal: null, pollHandle: null, inFlight: false };
  const pendingStorageKey = 'orient.workbench.pending-task.v1';
  const unconfirmedMessage = 'تعذّر التحقق من نتيجة التغيير؛ لا تكرّر الطلب. راجع سجل المهام للقراءة فقط.';
  let blocked = false;
  function lockSubmission() {
    blocked = true;
    $('submitTask').disabled = true;
    $('goal').readOnly = true;
    $('clearGoal').disabled = true;
    document.querySelectorAll('[data-project-goal]').forEach(button => { button.disabled = true; });
    message('submitMessage', unconfirmedMessage, 'error');
  }
  function persistPendingTask() {
    try {
      if (state.pendingKey && state.pendingGoal) {
        sessionStorage.setItem(pendingStorageKey, JSON.stringify({ key: state.pendingKey, goal: state.pendingGoal, ...(blocked ? { unconfirmed: true } : {}) }));
      } else {
        sessionStorage.removeItem(pendingStorageKey);
      }
    } catch {
      // The in-memory retry state remains usable if browser storage is unavailable.
    }
  }
  function restorePendingTask() {
    try {
      const raw = sessionStorage.getItem(pendingStorageKey);
      if (!raw) return;
      const saved = JSON.parse(raw);
      if (saved && typeof saved.key === 'string' && saved.key.length >= 8 && saved.key.length <= 200 &&
          typeof saved.goal === 'string' && saved.goal.trim() && saved.goal.length <= 5000) {
        state.pendingKey = saved.key;
        state.pendingGoal = saved.goal;
        $('goal').value = saved.goal;
        if (saved.unconfirmed === true) { lockSubmission(); return; }
        message('submitMessage', 'استُعيد طلب إرسال غير محسوم من الجلسة الحالية. أعد المحاولة بالنص نفسه للحفاظ على مفتاح منع التكرار.');
      } else {
        sessionStorage.removeItem(pendingStorageKey);
      }
    } catch {
      // Invalid or unavailable session storage must not break the workbench.
    }
  }
  const terminal = new Set(['completed', 'failed', 'cancelled', 'rejected', 'needs_review']);
  const statusLabel = value => {
    const key = String(value || 'unknown').toLowerCase();
    const labels = { needs_review: 'النتيجة غير مؤكدة', queued: 'في الانتظار', pending: 'معلق', running: 'قيد التنفيذ', paused: 'متوقف مؤقتًا', awaiting_approval: 'ينتظر الموافقة', completed: 'مكتمل', failed: 'فشل', cancelled: 'أُلغي', rejected: 'مرفوض', unknown: 'غير معروف' };
    return labels[key] || String(value || 'غير معروف');
  };
  function verifiedResolution(task) {
    const result = task.resolution;
    return task.status === 'needs_review' && task.review?.reason === 'outcome_unknown' &&
      result?.kind === 'verified' && result.retryable === false && typeof result.checkedAt === 'string' &&
      Number.isFinite(Date.parse(result.checkedAt)) && new Date(result.checkedAt).toISOString() === result.checkedAt
      ? result : null;
  }
  function projectFailure(task) {
    if (task?.status === 'needs_review') {
      const result = verifiedResolution(task);
      if (result) {
        return 'الحالة الأصلية: النتيجة غير مؤكدة. نتيجة المراجعة: تم التحقق من التنفيذ بالأدلة. وقت التحقق: ' + result.checkedAt;
      }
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
  const taskLabel = task => projectFailure(task) || statusLabel(task.status);
  const safeDate = value => {
    if (!value) return 'غير متاح';
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString('ar-EG');
  };
  function message(id, text, kind = '') {
    const node = $(id);
    node.textContent = text;
    node.classList.toggle('error', kind === 'error');
    node.classList.toggle('success', kind === 'success');
  }
  async function request(path, options = {}) {
    if (options.method === 'POST') {
      const session = await request('/owner/session');
      if (!session.csrfToken) throw new Error('يلزم تسجيل دخول المالك.');
      options = { ...options, headers: { ...options.headers, 'X-ORIENT-CSRF': session.csrfToken } };
    }
    const response = await fetch(path, {
      ...options,
      cache: 'no-store',
      credentials: 'same-origin',
      headers: { Accept: 'application/json', ...(options.headers || {}) }
    });
    const raw = await response.text();
    let body;
    try { body = raw ? JSON.parse(raw) : {}; } catch { body = { message: raw.slice(0, 500) }; }
    if (!response.ok) {
      const error = new Error(body.message || body.code || ('HTTP ' + response.status));
      error.status = response.status;
      error.code = body.code;
      error.unconfirmed = response.status === 503 && body.ok === false && body.code === 'PROJECT_EXECUTION_STATUS_UNCONFIRMED' && body.retryable === false;
      const task = body.task;
      if (response.status === 409 && body.ok === false && body.retryable === false &&
          typeof task?.id === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(task.id) &&
          ((task?.status === 'needs_review' && task.review?.retryable === false &&
            ((body.code === 'PROJECT_EXECUTION_OUTCOME_UNKNOWN' && task.review.reason === 'outcome_unknown') ||
             (body.code === 'PROJECT_EXECUTION_RECONCILIATION_CONFLICT' && task.review.reason === 'reconciliation_conflict'))) ||
           (body.code === 'PROJECT_EXECUTION_ROLLED_BACK' && task.projectOutcome?.kind === 'rolled_back') ||
           (body.code === 'PROJECT_EXECUTION_OUTCOME_UNKNOWN' && task.projectOutcome?.kind === 'unknown')) && projectFailure(task)) {
        error.failedTask = task;
      }
      throw error;
    }
    return body;
  }
  function makeIdempotencyKey() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID();
    const bytes = new Uint8Array(16);
    if (window.crypto && typeof window.crypto.getRandomValues === 'function') {
      window.crypto.getRandomValues(bytes);
      return Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('');
    }
    throw new Error('المتصفح لا يوفر مولّد معرّف آمنًا؛ استخدم متصفحًا حديثًا عبر HTTPS أو localhost.');
  }
  function setConnection(ok, text) {
    $('connectionState').textContent = text;
    $('connectionDot').classList.toggle('ok', ok);
    $('connectionDot').classList.toggle('bad', !ok);
  }
  function statusClass(status) {
    const normalized = String(status || '').toLowerCase().replace(/[^a-z_-]/g, '');
    return ['completed', 'failed', 'cancelled', 'running', 'queued', 'pending'].includes(normalized) ? normalized : '';
  }
  function taskCard(task) {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'task' + (task.id === state.selectedId ? ' selected' : '');
    card.setAttribute('aria-pressed', String(task.id === state.selectedId));
    const row = document.createElement('div');
    row.className = 'task-row';
    const id = document.createElement('strong');
    id.className = 'task-id';
    id.textContent = String(task.id || 'معرّف غير متاح');
    const badge = document.createElement('span');
    badge.className = 'state ' + statusClass(task.status);
    badge.textContent = taskLabel(task);
    row.append(id, badge);
    const meta = document.createElement('div');
    meta.className = 'task-meta';
    const created = document.createElement('span');
    created.textContent = 'بدأت: ' + safeDate(task.createdAt);
    const updated = document.createElement('span');
    updated.textContent = 'آخر تحديث: ' + safeDate(task.updatedAt);
    meta.append(created, updated);
    card.append(row, meta);
    card.addEventListener('click', () => { void selectTask(task.id); });
    return card;
  }
  function renderTasks(items, append = false) {
    const list = $('taskList');
    if (!append) list.replaceChildren();
    for (const task of items) {
      if (!task || typeof task.id !== 'string' || !task.id) continue;
      list.append(taskCard(task));
    }
    if (!list.children.length) {
      const empty = document.createElement('div');
      empty.className = 'empty';
      empty.textContent = 'لا توجد مهام في السجل حتى الآن.';
      list.append(empty);
    }
  }
  async function loadTasks({ append = false } = {}) {
    const offset = append ? state.cursorOffset : 0;
    message('listMessage', 'جارٍ قراءة المهام الفعلية من الخادم…');
    try {
      const result = await request('/api/v1/tasks?limit=20&offset=' + offset);
      const items = Array.isArray(result.items) ? result.items : [];
      state.total = Number(result.page?.total) || 0;
      state.cursorOffset = offset + items.length;
      renderTasks(items, append);
      $('loadMore').disabled = state.cursorOffset >= state.total || items.length === 0;
      message('listMessage', 'تم تحميل ' + items.length + ' مهمة في هذه الصفحة؛ الإجمالي الذي أعلنه الخادم: ' + state.total + '.', 'success');
      setConnection(true, 'الخادم متصل · تمت قراءة API المهام');
    } catch (error) {
      if (!append) {
        $('taskList').replaceChildren();
        const empty = document.createElement('div');
        empty.className = 'empty';
        empty.textContent = 'تعذر تحميل المهام؛ لم يتم عرض بيانات بديلة.';
        $('taskList').append(empty);
      }
      $('loadMore').disabled = true;
      message('listMessage', 'فشل تحميل المهام: ' + error.message + (error.status === 401 ? '\nسجّل الدخول من مركز المالك /owner ثم افتح هذه الصفحة مجددًا.' : ''), 'error');
      setConnection(false, error.status === 401 ? 'يلزم تسجيل الدخول من /owner' : 'تعذر الاتصال بواجهة المهام');
    }
  }
  function renderProjectAuditSummary(root, task) {
    if (task.status !== 'completed' || task.projectAudit !== true) return;
    const summary = task.projectAuditSummary;
    const fields = [
      ['sourcePath', 'src/'],
      ['testPath', 'test/'],
      ['instructions', 'AGENT.md'],
      ['git', '.git'],
      ['manifest', 'ملف تعريف المشروع المدعوم']
    ];
    const labels = { detected: 'تم رصده', not_detected: 'لم يُرصد' };
    if (!summary || !fields.every(([key]) => typeof summary[key] === 'string' && Object.hasOwn(labels, summary[key]))) {
      const unavailable = document.createElement('p');
      unavailable.className = 'hint';
      unavailable.textContent = 'تعذّر عرض ملخص الفحص لهذه المهمة.';
      root.append(unavailable);
      return;
    }
    const section = document.createElement('section');
    section.id = 'projectAuditSummary';
    const title = document.createElement('h3');
    title.textContent = 'ملخص فحص المشروع (قراءة فقط)';
    section.append(title);
    const grid = document.createElement('div');
    grid.className = 'detail-grid';
    for (const [key, label] of fields) {
      const observation = document.createElement('div');
      observation.className = 'detail-cell';
      const name = document.createElement('small');
      if (key === 'manifest') {
        name.textContent = label;
      } else {
        const isolatedName = document.createElement('bdi');
        isolatedName.dir = 'ltr';
        isolatedName.textContent = label;
        name.append(isolatedName);
      }
      const value = document.createElement('strong');
      value.textContent = labels[summary[key]];
      observation.append(name, value);
      grid.append(observation);
    }
    section.append(grid);
    const limit = document.createElement('p');
    limit.className = 'hint';
    limit.textContent = 'لم تُشغّل الاختبارات أو البناء.';
    section.append(limit);
    root.append(section);
  }
  function renderDetails(task) {
    const root = $('taskDetails');
    root.replaceChildren();
    const grid = document.createElement('div');
    grid.className = 'detail-grid';
    const resolution = verifiedResolution(task);
    const statusFields = resolution ? [
      ['الحالة الأصلية', statusLabel(task.status)],
      ['نتيجة المراجعة', 'تم التحقق من التنفيذ بالأدلة'],
      ['وقت التحقق', resolution.checkedAt]
    ] : [['الحالة', taskLabel(task)]];
    const values = [
      ...statusFields,
      ['الخطوة الحالية', task.currentStep == null ? 'غير متاحة' : task.currentStep],
      ['الإلغاء مطلوب', task.cancellationRequested ? 'نعم' : 'لا'],
      ['وقت الإنشاء', safeDate(task.createdAt)],
      ['آخر تحديث', safeDate(task.updatedAt)],
      ['وقت الاكتمال', safeDate(task.completedAt)]
    ];
    for (const [label, value] of values) {
      const cell = document.createElement('div');
      cell.className = 'detail-cell';
      const small = document.createElement('small');
      small.textContent = label;
      const strong = document.createElement('strong');
      strong.textContent = String(value);
      cell.append(small, strong);
      grid.append(cell);
    }
    const id = document.createElement('p');
    id.className = 'task-id';
    id.textContent = String(task.id || '');
    root.append(id, grid);
    renderProjectAuditSummary(root, task);
    $('refreshSelected').disabled = !state.selectedId;
    $('copyTaskId').disabled = !state.selectedId;
  }
  function renderEvents(items) {
    const root = $('taskEvents');
    root.replaceChildren();
    $('eventCount').textContent = String(items.length);
    if (!items.length) {
      const empty = document.createElement('div');
      empty.className = 'empty';
      empty.textContent = 'لا توجد أحداث متاحة لهذه المهمة حتى الآن.';
      root.append(empty);
      return;
    }
    for (const event of items) {
      const card = document.createElement('article');
      card.className = 'event';
      const title = document.createElement('strong');
      title.textContent = String(event.type || 'حدث غير معروف') + (event.outcome ? ' · ' + event.outcome : '');
      const meta = document.createElement('small');
      meta.textContent = safeDate(event.timestamp) + ' · تسلسل ' + (event.sequence == null ? 'غير متاح' : event.sequence);
      card.append(title, meta);
      const detail = document.createElement('pre');
      detail.textContent = JSON.stringify({ stepId: event.stepId || undefined, details: event.details || undefined }, null, 2);
      card.append(detail);
      root.append(card);
    }
  }
  async function selectTask(id) {
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,200}$/.test(id)) {
      message('submitMessage', 'معرّف المهمة غير صالح.', 'error');
      return;
    }
    state.selectedId = id;
    $('refreshSelected').disabled = false;
    $('copyTaskId').disabled = false;
    renderTasksFromCurrentList();
    await refreshSelected();
  }
  function renderTasksFromCurrentList() {
    const cards = Array.from($('taskList').querySelectorAll('.task'));
    for (const card of cards) {
      const id = card.querySelector('.task-id')?.textContent;
      card.classList.toggle('selected', id === state.selectedId);
      card.setAttribute('aria-pressed', String(id === state.selectedId));
    }
  }
  async function refreshSelected() {
    if (!state.selectedId || state.inFlight) return;
    state.inFlight = true;
    $('refreshSelected').disabled = true;
    $('taskDetails').textContent = 'جارٍ قراءة الحالة والأحداث…';
    try {
      const id = encodeURIComponent(state.selectedId);
      const [detail, eventPage] = await Promise.all([
        request('/api/v1/tasks/' + id),
        request('/api/v1/tasks/' + id + '/events?limit=50')
      ]);
      if (state.selectedId !== detail.task?.id) return;
      renderDetails(detail.task);
      renderEvents(Array.isArray(eventPage.items) ? eventPage.items : []);
      const task = detail.task;
      if (!blocked && task && terminal.has(String(task.status).toLowerCase())) {
        message('submitMessage', 'الحالة التي أعادها الخادم: ' + taskLabel(task) + '. راجع الأحداث أدناه؛ لا تستنتج نجاحًا يتجاوز هذه الأدلة.', task.status === 'completed' ? 'success' : 'error');
      }
    } catch (error) {
      $('taskDetails').textContent = 'تعذر قراءة تفاصيل المهمة: ' + error.message;
      $('taskEvents').replaceChildren();
      const empty = document.createElement('div');
      empty.className = 'empty';
      empty.textContent = 'لم يتم تحميل الأحداث بسبب فشل الطلب.';
      $('taskEvents').append(empty);
    } finally {
      state.inFlight = false;
      $('refreshSelected').disabled = !state.selectedId;
    }
  }
  async function submitTask(event) {
    event.preventDefault();
    if (blocked) { lockSubmission(); return; }
    const goal = $('goal').value.trim();
    if (!goal) {
      message('submitMessage', 'اكتب هدف المهمة أولًا.', 'error');
      return;
    }
    if (goal !== state.pendingGoal) {
      state.pendingGoal = goal;
      state.pendingKey = null;
      persistPendingTask();
    }
    if (!state.pendingKey) {
      try { state.pendingKey = makeIdempotencyKey(); }
      catch (error) { message('submitMessage', error.message, 'error'); return; }
    }
    persistPendingTask();
    const button = $('submitTask');
    button.disabled = true;
    message('submitMessage', 'جارٍ إرسال المهمة. إذا انقطع الاتصال بعد الإرسال، ستُعاد المحاولة بنفس مفتاح منع التكرار.');
    let result;
    try {
      result = await request('/api/v1/tasks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': state.pendingKey },
        body: JSON.stringify({ goal, idempotencyKey: state.pendingKey })
      });
    } catch (error) {
      if (error.unconfirmed) { lockSubmission(); persistPendingTask(); return; }
      if (error.failedTask) {
        state.pendingKey = null;
        state.pendingGoal = null;
        persistPendingTask();
        $('goal').value = '';
        message('submitMessage', projectFailure(error.failedTask), 'error');
        setConnection(true, error.failedTask.status === 'needs_review' ? 'الخادم متصل · المراجعة مطلوبة' : 'الخادم متصل · نتيجة المهمة مؤكدة');
        button.disabled = false;
        await loadTasks();
        await selectTask(error.failedTask.id);
        return;
      }
      // This specific Runtime error is a definitive rejection, not an
      // ambiguous delivery. Other errors retain the key for reconciliation.
      if (error.status === 422 && error.code === 'TASK_GOAL_UNSUPPORTED') {
        state.pendingKey = null;
        state.pendingGoal = null;
        persistPendingTask();
        message('submitMessage', 'تم رفض المهمة: ' + error.message, 'error');
        setConnection(true, 'الخادم متصل · رفض المهمة مؤكد');
        button.disabled = false;
        return;
      }
      // Only a failed/ambiguous POST keeps the idempotency key for a safe retry.
      message('submitMessage', 'لم يمكن تأكيد نتيجة الإرسال: ' + error.message + '\nأعد المحاولة دون تغيير نص المهمة للحفاظ على مفتاح منع التكرار.', 'error');
      setConnection(false, 'تعذر تأكيد نتيجة الطلب؛ قد تكون النتيجة غير محسومة');
      button.disabled = false;
      return;
    }
    const task = result.task;
    if (!task || typeof task.id !== 'string' || !task.id) {
      message('submitMessage', 'استجابة الخادم لا تحتوي على معرّف مهمة صالح؛ لا تعِد الإرسال تلقائيًا. افحص سجل المهام أولًا.', 'error');
      setConnection(false, 'استجابة غير قابلة للتحقق');
      button.disabled = false;
      return;
    }
    // The server has acknowledged a durable task. Clear the retry key before
    // refreshing read-only views, so a later GET failure cannot invite a duplicate POST.
    state.pendingKey = null;
    state.pendingGoal = null;
    persistPendingTask();
    state.selectedId = task.id;
    $('goal').value = '';
    message('submitMessage', (result.replayed ? 'استجابة معاد تشغيلها لنفس الطلب. ' : 'استقبل الخادم المهمة. ') + 'المعرّف: ' + task.id + '\nالحالة الحالية: ' + taskLabel(task) + '. هذه ليست شهادة اكتمال.', ['failed', 'needs_review'].includes(task.status) ? 'error' : 'success');
    button.disabled = false;
    await loadTasks();
    await selectTask(task.id);
  }
  $('taskForm').addEventListener('submit', submitTask);
  document.querySelectorAll('[data-project-goal]').forEach(button => {
    button.addEventListener('click', () => {
      if (blocked) { lockSubmission(); return; }
      const goal = button.getAttribute('data-project-goal') || '';
      $('goal').value = goal;
      state.pendingGoal = null;
      state.pendingKey = null;
      persistPendingTask();
      message('submitMessage', 'تم تجهيز مهمة المشروع فقط. راجع نص الطلب ثم اضغط «إرسال المهمة»؛ لا يبدأ التنفيذ بمجرد اختيارها.');
      $('goal').focus();
    });
  });
  $('clearGoal').addEventListener('click', () => {
    if (blocked) { lockSubmission(); return; }
    $('goal').value = '';
    state.pendingGoal = null;
    state.pendingKey = null;
    persistPendingTask();
    message('submitMessage', 'تم مسح النص. لم يتم إرسال مهمة جديدة.');
  });
  $('refreshAll').addEventListener('click', async () => {
    await loadTasks();
    if (state.selectedId) await refreshSelected();
  });
  $('loadMore').addEventListener('click', () => { void loadTasks({ append: true }); });
  $('refreshSelected').addEventListener('click', () => { void refreshSelected(); });
  $('copyTaskId').addEventListener('click', async () => {
    if (!state.selectedId) return;
    try {
      await navigator.clipboard.writeText(state.selectedId);
      message('submitMessage', 'تم نسخ معرّف المهمة: ' + state.selectedId, 'success');
    } catch {
      message('submitMessage', 'تعذر النسخ التلقائي. معرّف المهمة: ' + state.selectedId, 'error');
    }
  });
  async function initialize() {
    restorePendingTask();
    await loadTasks();
    if (state.pollHandle) clearInterval(state.pollHandle);
    state.pollHandle = setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      void loadTasks();
      if (state.selectedId) void refreshSelected();
    }, 5000);
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      void loadTasks();
      if (state.selectedId) void refreshSelected();
    }
  });
  window.addEventListener('pagehide', () => {
    if (state.pollHandle) clearInterval(state.pollHandle);
  });
  void initialize();
})();
