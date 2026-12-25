'use strict';

// This is a projection of one observed local execution, not simulated state.
// See review/README.md for the exact recorded revision and reproducible evidence.
const recording = {
  revision: 'dc9fe2046941da5e78a411ea47d0f4525acd69b7',
  taskId: '5935105d-d276-4c42-9df4-4e394ae79b10',
  completedAt: '2026-12-25T22:30:55.942Z',
  durationSeconds: '15.92',
  goal: 'افحص المشروع الحالي قراءة فقط، واكتشف بنيته والاختبارات المتاحة، ثم أعطني ملخصًا بالأدلة والفجوات دون تعديل أي ملف.'
};

const copy = {
  en: {
    eyebrow: 'Open source · local-first', line1: 'Your AI, on your machine.', line2: 'The call is yours.',
    film: 'Watch the recording', install: 'Run ORIENT locally', record: 'Recorded · local ORIENT · read-only',
    evidence: 'From request to execution record.',
    explain: 'A real read-only project audit, recorded in the local Workbench with model provider set to none. This public site plays the recording; it does not execute a task.',
    date: 'Task completed (UTC)', revision: 'Recorded source revision', duration: 'Recording duration (seconds)',
    alt: 'The local ORIENT Workbench, showing a completed read-only project audit and task history.',
    video: 'Recorded local read-only audit', close: 'Close recording',
    transcript: 'The authenticated Workbench submits a read-only project audit, receives a completed task, displays five audit observations and reopens the persisted task. The recording contains no model inference, file modification or test/build execution.',
    proof: 'Recorded execution evidence', proofHeading: 'One task, actual results.', proofLimit: 'This evidence is from the recorded local run, not live activity on the public site.',
    request: 'Recorded request (Arabic)', requestTranslation: 'Read-only inspection of the current project structure and available tests; report observations without modifying files.',
    task: 'Task ID', completed: 'Completed', outcome: 'Recorded completed status',
    api: 'Actual HTTP responses', apiResult: 'Task creation 201 · Task detail 200 · Event list 200',
    observations: 'Five audit observations', observationResult: 'Source directory, test directory, AGENT.md, Git metadata and a supported project manifest detected.',
    events: 'Recorded events', eventResult: '37 returned by the task event API, including execution.step.completed and execution.completed.',
    boundaries: 'Recorded limits', boundaryResult: 'One project.audit step. No file modification permitted; no command execution permitted. Tests and builds were not run by this task.',
    persisted: 'Persisted task', persistedResult: 'Reopened after page reload from the real task list. Tracked project files were unchanged.',
    local: 'Try the same workflow on your own machine. The installation guide explains how to start the local Runtime; a hosted Runtime is not available on this site.',
    feature: 'Control, built into the workflow.',
    cards: [
      ['Local runtime', 'Submit supported tasks from the Workbench or CLI. This website does not run the local runtime.', 'product'],
      ['Review and approval', 'See the steps and their scope. Consequential actions can require an owner decision.', 'approvals'],
      ['Execution evidence', 'Check the task state and recorded events to see what completed, stopped, or failed.', 'product']
    ],
    more: 'Read more'
  },
  ar: {
    eyebrow: 'مفتوح المصدر · تشغيل محلي', line1: 'الوكيل على جهازك.', line2: 'والقرار لك.',
    film: 'شاهد التسجيل', install: 'شغّل ORIENT محليًا', record: 'مسجل · ORIENT المحلي · قراءة فقط',
    evidence: 'من الطلب إلى سجل التنفيذ.',
    explain: 'فحص مشروع حقيقي للقراءة فقط، مسجل من واجهة المهام المحلية دون استخدام نموذج. يعرض الموقع العام التسجيل ولا ينفّذ مهمة.',
    date: 'اكتمال المهمة (UTC)', revision: 'مراجعة المصدر المسجلة', duration: 'مدة التسجيل (ثانية)',
    alt: 'واجهة مهام ORIENT المحلية تعرض فحص مشروع مكتملًا للقراءة فقط وسجل المهام.',
    video: 'فحص محلي مسجل للقراءة فقط', close: 'أغلق التسجيل',
    transcript: 'ترسل واجهة المهام بعد تسجيل الدخول فحصًا للقراءة فقط، وتستقبل مهمة مكتملة، وتعرض خمس ملاحظات للفحص ثم تعيد فتح المهمة المحفوظة. لم يُستخدم نموذج، ولم تُعدّل ملفات، ولم تُشغّل الاختبارات أو البناء.',
    proof: 'دليل تنفيذ مسجل', proofHeading: 'مهمة واحدة، ونتائج حقيقية.', proofLimit: 'هذه الأدلة من التشغيل المحلي المسجل، وليست نشاطًا مباشرًا على الموقع العام.',
    request: 'الطلب المسجل', requestTranslation: '',
    task: 'معرّف المهمة', completed: 'مكتملة', outcome: 'حالة الاكتمال المسجلة',
    api: 'استجابات HTTP الفعلية', apiResult: 'إنشاء المهمة 201 · تفاصيل المهمة 200 · قائمة الأحداث 200',
    observations: 'خمس ملاحظات للفحص', observationResult: 'رُصد مجلد المصدر، ومجلد الاختبارات، وملف AGENT.md، وبيانات Git، وملف تعريف مشروع مدعوم.',
    events: 'الأحداث المسجلة', eventResult: 'أعادت واجهة أحداث المهمة 37 حدثًا، منها execution.step.completed وexecution.completed.',
    boundaries: 'حدود التشغيل المسجل', boundaryResult: 'خطوة واحدة project.audit. لا يُسمح بتعديل الملفات أو تنفيذ الأوامر. لم تُشغّل الاختبارات أو البناء في هذه المهمة.',
    persisted: 'المهمة المحفوظة', persistedResult: 'أُعيد فتح المهمة من القائمة الفعلية بعد إعادة تحميل الصفحة. لم تتغير ملفات المشروع المتتبعة.',
    local: 'جرّب مسار العمل نفسه على جهازك. يوضح دليل التثبيت طريقة تشغيل المحرّك المحلي؛ لا يتيح هذا الموقع محرّكًا مستضافًا.',
    feature: 'تابع ما يحدث من الخطة إلى النتيجة.',
    cards: [
      ['بيئة تشغيل محلية', 'أرسل المهام المدعومة من واجهة المهام أو سطر الأوامر. لا يشغّل هذا الموقع بيئة التشغيل المحلية.', 'product'],
      ['المراجعة والموافقة', 'راجع الخطوات ونطاقها. قد تتطلب الإجراءات المؤثرة قرار المالك.', 'approvals'],
      ['أدلة التنفيذ', 'افحص حالة المهمة وأحداثها لتعرف ما اكتمل أو توقف أو فشل.', 'product']
    ],
    more: 'اقرأ المزيد'
  }
};

function renderHome(language, info, relative, prefix, escape) {
  const t = copy[language];
  const asset = name => prefix + 'assets/' + name;
  const webm = asset('workbench-recording.webm');
  const mp4 = asset('workbench-recording.mp4');
  const revisionUrl = 'https://github.com/Orient-os/Orient/commit/' + recording.revision;
  return `<section class="hero">
  <p class="status"><span class="signal" aria-hidden="true"></span>${t.eyebrow}</p>
  <h1><span>${t.line1}</span><span>${t.line2}</span></h1><p class="lead">${escape(info.description)}</p>
  <div class="actions"><a class="primary" href="#recorded-demo">${t.film}</a><a class="secondary" href="${relative('install')}">${t.install}</a></div>
</section>
<section class="recording" id="recorded-demo" aria-labelledby="recorded-title">
  <div class="recording-copy"><p class="eyebrow" id="recording-label">${t.record}</p><h2 id="recorded-title">${t.evidence}</h2>
    <p>${t.explain}</p>
    <p>${t.date}: <time dir="ltr" datetime="${recording.completedAt}">2026-12-25 22:30:55 UTC</time><br>${t.duration}: <bdi>${recording.durationSeconds}</bdi></p>
    <a class="secondary" id="open-recording" href="${webm}">${t.film}</a>
    <noscript><a href="${mp4}">${t.film} (MP4)</a></noscript></div>
  <figure><img width="1600" height="1300" src="${asset('workbench-audit.webp')}" alt="${t.alt}"></figure>
</section>
<dialog id="recording-dialog" aria-labelledby="recording-title">
  <div class="dialog-header"><h2 id="recording-title">${t.video}</h2><button type="button" id="close-recording">${t.close}</button></div>
  <video controls playsinline preload="none" width="1600" height="1300" aria-describedby="recording-transcript">
    <source data-src="${webm}" type='video/webm; codecs="vp9"'>
    <source data-src="${mp4}" type='video/mp4; codecs="avc1.64002a"'>
    <a href="${mp4}">${t.film} (MP4)</a>
  </video><p id="recording-transcript">${t.transcript}</p>
</dialog>
<section class="section" id="recorded-evidence" aria-labelledby="evidence-title">
  <div class="section-heading"><div><p class="eyebrow">${t.proof}</p><h2 id="evidence-title">${t.proofHeading}</h2></div><p>${t.proofLimit}</p></div>
  <div class="chat">
    <div class="receipt">
      <p>${t.revision}: <a id="recorded-revision" href="${revisionUrl}" dir="ltr">${recording.revision}</a></p>
      <p>${t.task}: <bdi id="recorded-task" dir="ltr">${recording.taskId}</bdi></p>
      <p>${t.outcome}: <strong id="recorded-status">${t.completed}</strong></p>
      <p>${t.request}:</p>
      <p class="message" id="recorded-goal" lang="ar" dir="rtl">${escape(recording.goal)}</p>
      ${t.requestTranslation ? `<p>${t.requestTranslation}</p>` : ''}
    </div>
    <div class="capabilities">
      ${[[t.api, t.apiResult, 'recorded-api'], [t.observations, t.observationResult, 'recorded-observations'],
        [t.events, t.eventResult, 'recorded-events'], [t.boundaries, t.boundaryResult, 'recorded-limits'],
        [t.persisted, t.persistedResult, 'recorded-persistence']].map(([heading, text, id]) =>
        `<article id="${id}"><h3>${heading}</h3><p>${text}</p></article>`).join('')}
      <article><h3>${t.install}</h3><p>${t.local}</p><a id="recorded-install" href="${relative('install')}">${t.install}</a></article>
    </div>
  </div>
</section>
<section class="section" aria-labelledby="feature-title"><h2 id="feature-title">${t.feature}</h2>
  <div class="capabilities">${t.cards.map(([heading, body, route], index) =>
    `<article><span class="feature-index" aria-hidden="true">0${index + 1}</span><h3>${heading}</h3><p>${body}</p><a href="${relative(route)}" aria-label="${t.more}: ${heading}">${t.more}</a></article>`).join('')}</div>
</section>`;
}

module.exports = { renderHome };
