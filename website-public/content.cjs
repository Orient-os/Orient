'use strict';

const repository = 'https://github.com/Orient-os/Orient';
const installCommands = [
  'git clone https://github.com/Orient-os/Orient.git',
  'cd Orient',
  'npm ci',
  '',
  'read -rp "Local owner email: " ORIENT_OWNER_EMAIL',
  'read -rsp "Temporary 10-digit password: " ORIENT_OWNER_BOOTSTRAP_PASSWORD',
  'printf \'\\n\'',
  'export ORIENT_OWNER_EMAIL ORIENT_OWNER_BOOTSTRAP_PASSWORD',
  'npm start'
].join('\n');

const en = {
  navigation: { home: 'Home', about: 'About', install: 'Install', contact: 'Contact', reports: 'Reports', privacy: 'Privacy', terms: 'Terms' },
  labels: { nav: 'Main navigation', footer: 'Other pages', skip: 'Skip to content', try: 'How to try it', repo: 'View repository', contributors: 'Built by ORIENT ONE contributors' },
  home: {
    title: 'Personal AI. Under your control.',
    description: 'ORIENT ONE is a local AI runtime for turning goals into reviewable work, with approvals and a record of what ran.',
    stage: 'In active development',
    diagram: { caption: 'Execution path', input: 'Your goal', plan: 'Review the plan', approval: 'Approve consequential actions', result: 'Inspect the result', local: 'Runs on your machine' },
    features: [
      ['Keep execution local', 'The runtime belongs on your machine. The public site provides project information and installation instructions.'],
      ['Review consequential actions', 'Approvals give you a chance to review what the runtime is about to do.'],
      ['See what ran', 'Use execution records to inspect outcomes and see where a task stopped.']
    ]
  },
  about: {
    title: 'About ORIENT ONE',
    description: 'A personal AI runtime built in the open by ORIENT ONE contributors.'
  },
  install: {
    title: 'Install ORIENT locally',
    description: 'Run the development version on your own machine with Node.js 22 or later and npm.',
    setup: 'Install and start',
    instructions: 'In a Bash-compatible terminal, run the commands below. The current default branch requires exactly 10 digits for the temporary first-run password. Choose your own temporary value and enter an email address to use as your local sign-in identifier.',
    connect: 'Open your local runtime',
    signIn: 'When the runtime is ready, open http://127.0.0.1:8080/auth?mode=owner on the same device. Sign in with the identifier you configured, then change the temporary password when prompted.',
    local: 'This is a local development version. Keep the listener on loopback and use sample data for your first run.',
    docs: 'Read the runtime setup documentation'
  },
  reports: {
    title: 'Reports and complaints',
    description: 'Use the appropriate channel to report security and privacy problems, data loss, abuse or errors on the site.'
  },
  contact: {
    title: 'Contact',
    description: 'Find the appropriate channel for security reports, bugs and project questions.'
  },
  privacy: {
    title: 'Privacy',
    description: 'How the public website and the local ORIENT runtime handle information.'
  },
  terms: {
    title: 'Terms of use',
    description: 'Terms for using the ORIENT ONE public website and trying the development version.'
  }
};

const ar = {
  navigation: { home: 'الرئيسية', about: 'عن المشروع', install: 'التثبيت', contact: 'التواصل', reports: 'البلاغات', privacy: 'الخصوصية', terms: 'شروط الاستخدام' },
  labels: { nav: 'التنقل الرئيسي', footer: 'صفحات أخرى', skip: 'انتقل إلى المحتوى', try: 'كيف تجرّبه', repo: 'المستودع على GitHub', contributors: 'تطوير مساهمي ORIENT ONE' },
  home: {
    title: 'ذكاء اصطناعي شخصي تحت سيطرتك',
    description: 'أورينت ون بيئة تشغيل محلية تحوّل أهدافك إلى عمل يمكنك مراجعته، مع موافقات وسجل لما نُفّذ.',
    stage: 'قيد التطوير',
    diagram: { caption: 'مسار التنفيذ', input: 'حدّد هدفك', plan: 'راجع الخطة', approval: 'وافق على الإجراءات المؤثرة', result: 'افحص النتيجة', local: 'التشغيل على جهازك' },
    features: [
      ['شغّل على جهازك', 'تعمل بيئة التشغيل على جهازك. يحتوي الموقع العام على معلومات المشروع وتعليمات التثبيت.'],
      ['راجع الإجراءات المؤثرة', 'تتيح لك الموافقات مراجعة ما ستفعله بيئة التشغيل قبل التنفيذ.'],
      ['اطّلع على ما نُفّذ', 'استخدم سجلات التنفيذ لمراجعة النتائج ومعرفة أين توقّفت المهمة.']
    ]
  },
  about: {
    title: 'عن أورينت ون',
    description: 'بيئة تشغيل شخصية للذكاء الاصطناعي يطوّرها مساهمو ORIENT ONE بصورة علنية.'
  },
  install: {
    title: 'ثبّت أورينت على جهازك',
    description: 'شغّل نسخة التطوير محليًا باستخدام Node.js 22 أو إصدار أحدث، مع npm.',
    setup: 'ثبّت وشغّل',
    instructions: 'نفّذ الأوامر التالية في طرفية تدعم Bash. يتطلّب الفرع الرئيسي الحالي كلمة مرور مؤقتة من 10 أرقام بالضبط عند التشغيل الأول. اختر قيمة مؤقتة خاصة بك وأدخل عنوان بريد لتستخدمه معرّفًا لتسجيل الدخول المحلي.',
    connect: 'افتح بيئة التشغيل المحلية',
    signIn: 'بعد بدء التطبيق، افتح http://127.0.0.1:8080/auth?mode=owner من الجهاز نفسه. سجّل الدخول بالمعرّف الذي أعددته وغيّر كلمة المرور المؤقتة عندما يطلب التطبيق ذلك.',
    local: 'هذه نسخة تطوير محلية. أبقِ الاتصال على عنوان الجهاز المحلي واستخدم بيانات تجريبية في أول تشغيل.',
    docs: 'اقرأ وثائق إعداد بيئة التشغيل'
  },
  reports: {
    title: 'البلاغات والشكاوى',
    description: 'القنوات المناسبة للإبلاغ عن مشكلات الأمان والخصوصية أو فقدان البيانات أو إساءة الاستخدام أو أخطاء الموقع.'
  },
  contact: {
    title: 'التواصل',
    description: 'القنوات المناسبة للإبلاغ عن مشكلات الأمان والأخطاء وطرح الأسئلة عن المشروع.'
  },
  privacy: {
    title: 'الخصوصية',
    description: 'كيف يتعامل الموقع العام وبيئة تشغيل أورينت المحلية مع المعلومات.'
  },
  terms: {
    title: 'شروط الاستخدام',
    description: 'شروط استخدام الموقع العام لأورينت ون وتجربة نسخة التطوير.'
  }
};

module.exports = { content: { en, ar }, repository, installCommands };
