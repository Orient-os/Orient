'use strict';

(() => {
  const ar = document.documentElement.lang === 'ar';
  const t = (en, arabic) => ar ? arabic : en;
  const byId = id => document.getElementById(id);
  const form = byId('request-form');
  if (!form) return;
  const input = byId('request');
  const examples = [...form.querySelectorAll('[data-example]')];
  const fields = byId('demo-fields');
  const card = byId('approval-card');
  const status = byId('task-status');
  const steps = byId('steps');
  const decision = byId('decision');
  const receipt = byId('receipt');
  const reset = byId('reset');
  const submitted = byId('submitted-request');

  const fixtures = {
    audit: {
      labels: [t('Inspect the sample project', 'افحص المشروع التجريبي'), t('Check its documentation and test command', 'راجع التوثيق وأمر الاختبار'), t('Generate the audit summary', 'جهّز ملخص الفحص')],
      actions: [sample => { sample.files = ['README.md', 'package.json']; }, sample => { sample.testCommand = 'npm test'; },
        sample => t(`Found ${sample.files.length} sample files; test command: ${sample.testCommand}. No sample files changed.`, 'وُجد ملفان تجريبيان. أمر الاختبار: npm test. لم يتغيّر أي ملف تجريبي.')]
    },
    docs: {
      labels: [t('Open the sample README', 'افتح ملف README التجريبي'), t('Add a quick-start line to the in-memory sample', 'أضف سطر تشغيل إلى النسخة الموجودة في الذاكرة'), t('Compare the sample before and after', 'قارن النسخة التجريبية قبل التعديل وبعده')],
      actions: [sample => { sample.before = sample.readme = '# Sample project'; },
        sample => { sample.readme += '\nRun npm test.'; },
        sample => sample.before !== sample.readme && t('One line added to the in-memory README sample. No real files changed.', 'أُضيف سطر واحد إلى عيّنة README في ذاكرة الصفحة. لم يتغيّر أي ملف حقيقي.')]
    },
    custom: {
      labels: [t('Capture the request in page memory', 'اقرأ الطلب المسجّل في ذاكرة الصفحة'), t('Run a read-only sample check', 'افحص العيّنة للقراءة فقط'), t('Package the sample result', 'جهّز نتيجة العيّنة')],
      actions: [sample => { sample.intentLength = sample.request.length; }, sample => { sample.checks = ['scope', 'sample data']; },
        sample => sample.intentLength > 0 && sample.checks.length === 2 && t('Two sample checks completed. Free text was not interpreted as a command; no model or file access was used.', 'اكتمل فحصان للعيّنة. لم يُفسّر النص كأمر، ولم يُستخدم نموذج أو وصول إلى الملفات.')]
    }
  };

  let active = null;
  let sequence = 0;
  let timer = null;

  function element(tag, text, className) {
    const node = document.createElement(tag);
    node.textContent = text;
    if (className) node.className = className;
    return node;
  }
  function setStatus(state, text) {
    status.dataset.state = state;
    status.textContent = text;
  }
  function lockForm(locked) {
    fields.disabled = locked;
  }
  function deliver(outcome) {
    const count = active.completed;
    const approved = outcome === 'completed';
    const title = approved ? t('Simulation receipt', 'إيصال المحاكاة') : t('Decline receipt', 'إيصال الرفض');
    const result = approved ? active.result : t('Declined. No steps ran; no sample or real files were changed.', 'رُفضت الخطة. لم تُنفّذ أي خطوة ولم يتغيّر أي ملف تجريبي أو حقيقي.');
    receipt.replaceChildren(element('h4', title), element('p', result),
      element('p', t(`Receipt ${active.id} · ${count}/3 steps`, `الإيصال ${active.id} · عدد الخطوات المنفذة: ${count} من ٣`), 'receipt-meta'));
    receipt.dataset.outcome = outcome;
    receipt.dataset.completed = String(count);
    receipt.hidden = false;
    receipt.focus();
  }

  function showPlan(request, kind) {
    if (active || !request || request.length > 180) return;
    const fixture = fixtures[kind] ?? fixtures.custom;
    active = { id: ++sequence, fixture, completed: 0, sample: { request }, phase: 'waiting' };
    submitted.textContent = request;
    submitted.hidden = false;
    steps.replaceChildren(...fixture.labels.map(label => {
      const row = document.createElement('li');
      row.append(element('span', label), element('span', t('Pending', 'لم تبدأ'), 'step-state'));
      row.dataset.stepState = 'pending';
      return row;
    }));
    setStatus('waiting', t('Awaiting approval', 'بانتظار الموافقة'));
    card.hidden = false;
    decision.hidden = false;
    reset.hidden = false;
    byId('plan-title').focus();
    lockForm(true);
  }

  function startRunning() {
    if (active?.phase !== 'waiting') return;
    const job = active;
    job.phase = 'running';
    decision.hidden = true;
    setStatus('running', t('Running in the browser', 'تعمل المحاكاة في المتصفح'));
    status.tabIndex = -1;
    status.focus();
    function next() {
      if (active !== job) return;
      const index = job.completed;
      const row = steps.children[index];
      row.dataset.stepState = 'running';
      row.lastElementChild.textContent = t('Running', 'قيد المحاكاة');
      timer = setTimeout(() => {
        if (active !== job) return;
        const result = job.fixture.actions[index](job.sample);
        job.completed += 1;
        setStatus('running', t(`Running in the browser · ${job.completed}/3`, `تعمل المحاكاة · اكتملت ${job.completed} من ٣`));
        row.dataset.stepState = 'done';
        row.lastElementChild.textContent = t('Done', 'اكتملت');
        if (job.completed < job.fixture.actions.length) {
          next();
        } else {
          job.phase = 'completed';
          job.result = result;
          setStatus('complete', t('Simulation completed', 'اكتملت المحاكاة'));
          deliver('completed');
        }
      }, 420);
    }
    next();
  }

  function decline() {
    if (active?.phase !== 'waiting') return;
    active.phase = 'denied';
    decision.hidden = true;
    for (const row of steps.children) {
      row.dataset.stepState = 'skipped';
      row.lastElementChild.textContent = t('Not run', 'لم تُنفّذ');
    }
    setStatus('denied', t('Declined · nothing ran', 'مرفوضة · لم يُنفّذ شيء'));
    deliver('denied');
  }

  function clear() {
    clearTimeout(timer);
    active = null;
    card.hidden = submitted.hidden = receipt.hidden = decision.hidden = reset.hidden = true;
    submitted.textContent = status.textContent = '';
    delete receipt.dataset.outcome;
    delete receipt.dataset.completed;
    steps.replaceChildren();
    receipt.replaceChildren();
    lockForm(false);
    input.value = '';
    input.focus();
  }

  form.addEventListener('submit', event => {
    event.preventDefault();
    const request = input.value.trim();
    const sample = examples.find(button => button.textContent.trim() === request);
    if (!request) {
      input.value = '';
      input.reportValidity();
      return;
    }
    showPlan(request, sample?.dataset.example ?? 'custom');
  });
  for (const button of examples) {
    button.addEventListener('click', () => {
      if (!active) {
        input.value = button.textContent.trim();
        showPlan(input.value, button.dataset.example);
      }
    });
  }
  byId('approve').addEventListener('click', startRunning);
  byId('deny').addEventListener('click', decline);
  reset.addEventListener('click', clear);
  fields.disabled = false;

  const open = byId('open-recording');
  const dialog = byId('recording-dialog');
  const video = dialog.querySelector('video');
  if (typeof dialog.showModal === 'function') {
    open.addEventListener('click', event => {
      event.preventDefault();
      if (dialog.open) return;
      video.src = video.dataset.source;
      dialog.showModal();
      byId('close-recording').focus();
      video.play().catch(() => {});
    });
    byId('close-recording').addEventListener('click', () => dialog.close());
    dialog.addEventListener('close', () => {
      video.pause();
      video.removeAttribute('src');
      video.load();
      open.focus();
    });
  }
})();
