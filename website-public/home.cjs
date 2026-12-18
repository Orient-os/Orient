'use strict';

const copy = {
  en: {
    eyebrow: 'Open source · local-first', line1: 'Your AI, on your machine.', line2: 'The call is yours.',
    try: 'Try the interactive demo', film: 'Watch the 15-second recording', title: 'Try an ORIENT task',
    mode: 'Browser simulation', limit: 'Uses sample data inside this page. No server, model, or real files. Do not enter sensitive information.',
    nojs: 'Enable JavaScript for the simulation, or watch the recording above.',
    prompt: 'Describe a task', placeholder: 'e.g. Add a quick-start note', send: 'Show plan', reset: 'Reset demo',
    samples: 'Example requests', audit: 'Audit a sample project', docs: 'Add a quick-start note', card: 'Task plan and decision',
    approve: 'Approve simulation', deny: 'Decline', record: 'Recorded on local ORIENT',
    evidence: 'From request to execution record.', explain: 'A real read-only project audit: see the completed task and the execution event.',
    alt: 'The local ORIENT Workbench with a completed project audit selected.',
    video: 'Local read-only audit recording', close: 'Close recording',
    transcript: 'The Workbench submits a read-only audit. The runtime reports completion and logs the completed step. Tracked project files were unchanged. Recorded at source revision 0ae1665.',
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
    try: 'جرّب المحاكاة التفاعلية', film: 'شاهد التسجيل في ١٥ ثانية', title: 'جرّب مهمة في ORIENT',
    mode: 'محاكاة في المتصفح', limit: 'بيانات تجريبية داخل الصفحة، بلا خادم أو نموذج أو ملفات حقيقية. لا تدخل معلومات حساسة.',
    nojs: 'فعّل JavaScript لاستخدام المحاكاة، أو شاهد التسجيل بالأعلى.',
    prompt: 'صِف المهمة', placeholder: 'مثال: أضف ملاحظة عن التشغيل', send: 'اعرض الخطة', reset: 'إعادة ضبط المحاكاة',
    samples: 'طلبات تجريبية', audit: 'افحص مشروعًا تجريبيًا', docs: 'أضف ملاحظة عن التشغيل', card: 'خطة المهمة والقرار',
    approve: 'وافق على المحاكاة', deny: 'ارفض', record: 'تسجيل حقيقي من ORIENT المحلي',
    evidence: 'من الطلب إلى سجل التنفيذ.', explain: 'فحص مشروع للقراءة فقط. شاهد المهمة المكتملة وحدث التنفيذ الفعلي.',
    alt: 'واجهة مهام ORIENT المحلية تعرض فحص مشروع مكتملًا.',
    video: 'تسجيل فحص محلي للقراءة فقط', close: 'أغلق التسجيل',
    transcript: 'ترسل واجهة المهام فحصًا للقراءة فقط. يبلّغ المحرّك باكتماله ويسجّل اكتمال الخطوة. لم تتغير ملفات المشروع المتتبعة. نسخة التسجيل: 0ae1665.',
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
  const video = asset('workbench-recording.mp4');
  return `<section class="hero">
  <p class="status"><span class="signal" aria-hidden="true"></span>${t.eyebrow}</p>
  <h1><span>${t.line1}</span><span>${t.line2}</span></h1><p class="lead">${escape(info.description)}</p>
  <div class="actions"><a class="primary" href="#try">${t.try}</a><a class="secondary" href="#recorded-demo">${t.film}</a></div>
</section>
<section class="recording" id="recorded-demo" aria-labelledby="recorded-title">
  <div class="recording-copy"><p class="eyebrow">${t.record}</p><h2 id="recorded-title">${t.evidence}</h2>
    <p>${t.explain}</p><a class="secondary" id="open-recording" href="${video}">${t.film}</a></div>
  <figure><img width="1120" height="672" src="${asset('workbench-audit.webp')}" alt="${t.alt}"></figure>
</section>
<dialog id="recording-dialog" aria-labelledby="recording-title">
  <div class="dialog-header"><h2 id="recording-title">${t.video}</h2><button type="button" id="close-recording">${t.close}</button></div>
  <video controls playsinline preload="none" width="1120" height="720" aria-describedby="recording-transcript" data-source="${video}">
    <a href="${video}">${t.film}</a>
  </video><p id="recording-transcript">${t.transcript}</p>
</dialog>
<section class="section experiment" id="try" aria-labelledby="demo-title">
  <div class="section-heading"><div><p class="eyebrow">${t.mode}</p><h2 id="demo-title">${t.title}</h2></div><p id="explanation">${t.limit}</p></div>
  <div class="chat">
    <noscript><p>${t.nojs}</p></noscript>
    <form id="request-form" aria-describedby="explanation">
      <fieldset disabled id="demo-fields"><legend class="sr-only">${t.prompt}</legend>
        <div class="examples" role="group" aria-label="${t.samples}"><button type="button" data-example="audit">${t.audit}</button><button type="button" data-example="docs">${t.docs}</button></div>
        <label for="request">${t.prompt}</label>
        <div class="composer"><input id="request" name="request" dir="auto" required maxlength="180" placeholder="${t.placeholder}" autocomplete="off"><button type="submit" class="primary" id="show-plan">${t.send}</button></div>
      </fieldset>
    </form>
    <p id="submitted-request" class="message" dir="auto" hidden></p>
    <section id="approval-card" class="approval" aria-labelledby="plan-title" hidden>
      <header class="plan-heading"><h3 id="plan-title" tabindex="-1">${t.card}</h3><p id="task-status" class="state" role="status"></p></header>
      <ol id="steps" class="steps"></ol><div id="decision" class="actions"><button type="button" id="approve" class="primary">${t.approve}</button><button type="button" id="deny">${t.deny}</button></div>
      <div id="receipt" class="receipt" hidden tabindex="-1"></div>
    </section><button id="reset" type="button" class="reset" hidden>${t.reset}</button>
  </div>
</section>
<section class="section" aria-labelledby="feature-title"><h2 id="feature-title">${t.feature}</h2>
  <div class="capabilities">${t.cards.map(([heading, body, route], index) =>
    `<article><span class="feature-index" aria-hidden="true">0${index + 1}</span><h3>${heading}</h3><p>${body}</p><a href="${relative(route)}" aria-label="${t.more}: ${heading}">${t.more}</a></article>`).join('')}</div>
</section>`;
}

module.exports = { renderHome };
