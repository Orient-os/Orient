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

const personalRecording = {
  revision: '124ffb14eff30964345474c0d7b23563c23daa15',
  recordedAt: '2026-12-26T11:28:13.584828Z',
  dateLabel: '2026-12-26 11:28:13 UTC',
  durationSeconds: '24.800',
  width: 1440,
  height: 900,
  posterWidth: 1440,
  posterHeight: 900,
  mp4Codec: 'avc1.640028'
};

const copy = {
  en: {
    eyebrow: 'Open source · local-first', line1: 'Your AI, on your machine.', line2: 'The call is yours.',
    personalFilm: 'Watch the personal assistant',
    personalLabel: 'Recorded · local ORIENT · personal account',
    personalHeading: 'A personal assistant on your own machine.',
    personalExplain: 'An actual recording of ORIENT under an ordinary local user account, with the model provider set to none, on the source revision below. The public page only plays the recording; it does not start a Runtime.',
    personalLimits: 'This local deterministic path is gated on Linux with JSON or SQLite persistence and ORIENT_ANSWER_ONLY_ENABLED=1 and ORIENT_PERSONAL_UI_ENABLED=1. It is not live inference, a hosted assistant, or proof of physical-device synchronization.',
    personalAlt: 'The local ORIENT personal assistant under an ordinary user account.',
    personalVideo: 'Recorded local personal assistant',
    personalTranscript: 'A synthetic account saves a fictional workshop note, searches for “workshop begins”, retrieves the exact quote “The workshop begins at 10:30.” and opens its source at the matching line. The assistant produces a three-item checklist; Today saves the dated list, marks one of three items complete and preserves that state after reload. No owner project audit or agent execution is claimed.',
    personalDate: 'Recorded (UTC)',
    historicalHeading: 'Earlier recording: owner project audit.',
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
    personalFilm: 'شاهد المساعد الشخصي',
    personalLabel: 'مسجل · ORIENT المحلي · حساب مستخدم عادي',
    personalHeading: 'مساعد شخصي على جهازك.',
    personalExplain: 'تسجيل فعلي لـ ORIENT بحساب مستخدم محلي عادي دون استخدام نموذج على مراجعة المصدر الموضحة أدناه. يعرض الموقع العام التسجيل فقط ولا يشغّل المحرّك.',
    personalLimits: 'هذا المسار المحلي الحتمي متاح بشرط استخدام Linux مع تخزين JSON أو SQLite وتفعيل ORIENT_ANSWER_ONLY_ENABLED=1 وORIENT_PERSONAL_UI_ENABLED=1. ليس استدلالًا حيًا أو مساعدًا مستضافًا أو دليلًا على المزامنة بين الأجهزة الفعلية.',
    personalAlt: 'المساعد الشخصي المحلي لـ ORIENT بحساب مستخدم عادي.',
    personalVideo: 'المساعد الشخصي المحلي المسجل',
    personalTranscript: 'يسجل حساب تجريبي ملاحظة خيالية لتخطيط ورشة عمل، ويبحث عن “workshop begins” ويستخرج الاقتباس الحرفي “The workshop begins at 10:30.” ويفتح المصدر عند السطر المطابق. ينشئ المساعد قائمة من ثلاثة بنود، وتحفظ واجهة Today القائمة المؤرخة وتحدد بندًا واحدًا من ثلاثة كمكتمل؛ وتبقى الحالة بعد إعادة التحميل. لا يدّعي هذا التسجيل إجراء فحص مشروع المالك أو تنفيذ وكيل.',
    personalDate: 'وقت التسجيل (UTC)',
    historicalHeading: 'تسجيل سابق: فحص مشروع المالك.',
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
  const personalWebm = asset('personal-recording.webm');
  const personalMp4 = asset('personal-recording.mp4');
  const personalRevisionUrl = 'https://github.com/Orient-os/Orient/commit/' + personalRecording.revision;
  return `<section class="hero">
  <p class="status"><span class="signal" aria-hidden="true"></span>${t.eyebrow}</p>
  <h1><span>${t.line1}</span><span>${t.line2}</span></h1><p class="lead">${escape(info.description)}</p>
  <div class="actions"><a class="primary" href="#recorded-personal">${t.personalFilm}</a><a class="secondary" href="${relative('install')}">${t.install}</a></div>
</section>
<section class="recording" id="recorded-personal" aria-labelledby="personal-title">
  <div class="recording-copy"><p class="eyebrow" id="personal-label">${t.personalLabel}</p><h2 id="personal-title">${t.personalHeading}</h2>
    <p>${t.personalExplain}</p>
    <p id="personal-revision">${t.revision}: <a href="${personalRevisionUrl}" dir="ltr">${personalRecording.revision}</a></p>
    <p>${t.personalDate}: <time dir="ltr" datetime="${personalRecording.recordedAt}">${personalRecording.dateLabel}</time><br>${t.duration}: <bdi>${personalRecording.durationSeconds}</bdi></p>
    <p id="personal-flow">${t.personalTranscript}</p>
    <p id="personal-limits">${t.personalLimits}</p>
    <a class="secondary" id="open-personal-recording" href="${personalWebm}">${t.personalFilm}</a>
    <noscript><a href="${personalMp4}">${t.personalFilm} (MP4)</a></noscript></div>
  <figure><img width="${personalRecording.posterWidth}" height="${personalRecording.posterHeight}" src="${asset('personal-assistant.webp')}" alt="${t.personalAlt}"></figure>
</section>
<dialog id="personal-recording-dialog" aria-labelledby="personal-recording-title">
  <div class="dialog-header"><h2 id="personal-recording-title">${t.personalVideo}</h2><button type="button" id="close-personal-recording">${t.close}</button></div>
  <video controls playsinline preload="none" width="${personalRecording.width}" height="${personalRecording.height}" aria-describedby="personal-recording-transcript">
    <source data-src="${personalWebm}" type='video/webm; codecs="vp9"'>
    <source data-src="${personalMp4}" type='video/mp4; codecs="${personalRecording.mp4Codec}"'>
    <a href="${personalMp4}">${t.personalFilm} (MP4)</a>
  </video><p id="personal-recording-transcript">${t.personalTranscript}</p>
</dialog>
<section class="section" aria-label="${t.historicalHeading}">
  <h2>${t.historicalHeading}</h2>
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
