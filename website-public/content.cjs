'use strict';

const { MIN_OWNER_PASSWORD_LENGTH } = require('../src/core/security/password-policy');

const repository = 'https://github.com/Orient-os/Orient';
const installCommands = [
  'git clone https://github.com/Orient-os/Orient.git',
  'cd Orient',
  'npm ci',
  '',
  'read -rp "Local owner email: " ORIENT_OWNER_EMAIL',
  'read -rsp "Temporary owner password: " ORIENT_OWNER_BOOTSTRAP_PASSWORD',
  'printf \'\\n\'',
  'export ORIENT_OWNER_EMAIL ORIENT_OWNER_BOOTSTRAP_PASSWORD',
  'npm start'
].join('\n');

const en = {
  navigation: { home: 'Home', product: 'Product', approvals: 'Approvals', android: 'Android', about: 'About', install: 'Guide', connect: 'Connect', contact: 'Contact', reports: 'Reports', privacy: 'Privacy', terms: 'Terms' },
  labels: { nav: 'Main navigation', footer: 'Other pages', skip: 'Skip to content', contributors: 'Built by ORIENT contributors' },
  home: {
    title: 'Your AI, on your machine. The call is yours.',
    description: 'ORIENT is a local AI runtime for turning goals into reviewable work, with approvals and a record of what ran.'
  },
  product: {
    title: 'A local runtime you can inspect',
    description: 'ORIENT coordinates tasks, tools, approvals and execution records on your computer.',
    sections: [
      ['One runtime', 'The browser workbench, CLI and Android companion submit tasks through the runtime. The clients are not separate execution engines.'],
      ['Tools and task history', 'Use the local workbench to submit supported tasks and inspect status and recorded events. The homepage shows recordings of an ordinary-account local assistant and an earlier owner project audit, not a connection to the Runtime.'],
      ['Planned', 'A hosted runtime you can start from this public website is not available.']
    ]
  },
  approvals: {
    title: 'Review consequential actions',
    description: 'ORIENT can require an owner decision before authorized tools perform consequential work.',
    sections: [
      ['Before a decision', 'Review the proposed steps, which files or tools are in scope, and what the task requests. An approval does not grant tools permissions they do not already have.'],
      ['After a decision', 'Use task state and recorded events to find out what actually ran. A successful submission alone does not mean execution completed.'],
      ['Recorded evidence', 'The earlier homepage recording shows a completed read-only owner project audit, not a consequential action or its approval decision. The personal assistant recording uses an ordinary local account. Use your local Runtime to inspect supported approval workflows.']
    ]
  },
  android: {
    title: 'ORIENT on Android',
    description: 'A Kotlin companion for an ORIENT service running on the same Android device.',
    sections: [
      ['Available in source', 'Sign in to the local service, submit supported tasks, and inspect task and execution status. The companion can hand off a call to the system dialer.'],
      ['Planned, not implemented', 'A background phone agent and additional device integrations are not available. This companion does not record calls or send messages.']
    ]
  },
  about: {
    title: 'About ORIENT',
    description: 'A personal AI runtime built in the open by ORIENT contributors.'
  },
  connect: {
    title: 'Connect your device',
    description: 'Connect the website to the ORIENT Runtime running on this device.',
    permission: 'Chrome may ask for permission to connect to this device (loopback). This is expected.',
    install: 'Install and start the local Runtime',
    localPairing: 'Open the local pairing screen and generate a one-time code',
    approve: 'Enter the code below, then approve the browser in the local pairing screen.',
    code: 'Six-digit pairing code',
    disconnect: 'Disconnect',
    noScript: 'Enable JavaScript to connect to the Runtime.'
  },
  install: {
    title: 'Install ORIENT locally',
    description: 'Run the development version on your own machine with Node.js 22 or later and npm.',
    setup: 'Install and start',
    instructions: `In a Bash-compatible terminal, run the commands below. Choose a temporary password with at least ${MIN_OWNER_PASSWORD_LENGTH} characters that is not commonly used. Check the owner bootstrap guide for the version you install. The email address is your local sign-in identifier.`,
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
    description: 'Terms for using the ORIENT public website and trying the development version.'
  }
};

const ar = {
  navigation: { home: 'الرئيسية', product: 'المنتج', approvals: 'الموافقات', android: 'أندرويد', about: 'عن المشروع', install: 'الدليل', connect: 'وصّل جهازك', contact: 'التواصل', reports: 'البلاغات', privacy: 'الخصوصية', terms: 'شروط الاستخدام' },
  labels: { nav: 'التنقل الرئيسي', footer: 'صفحات أخرى', skip: 'انتقل إلى المحتوى', contributors: 'تطوير مساهمي ORIENT' },
  home: {
    title: 'الوكيل على جهازك. والقرار لك.',
    description: 'ORIENT بيئة تشغيل محلية تحوّل أهدافك إلى عمل يمكنك مراجعته، مع موافقات وسجل لما نُفّذ.'
  },
  product: {
    title: 'بيئة تشغيل محلية يمكنك مراجعتها',
    description: 'ينسّق ORIENT المهام والأدوات والموافقات وسجل التنفيذ على جهازك.',
    sections: [
      ['محرّك واحد', 'ترسل واجهة المهام وسطر الأوامر وتطبيق أندرويد الطلبات إلى بيئة التشغيل. لا تعمل هذه الواجهات كمحرّكات تنفيذ منفصلة.'],
      ['الأدوات وسجل المهام', 'استخدم الواجهة المحلية لإرسال المهام المدعومة ومراجعة حالتها والأحداث المسجلة. تعرض الصفحة الرئيسية تسجيلًا لمساعد محلي بحساب عادي وفحصًا سابقًا لمشروع المالك، ولا تتصل ببيئة التشغيل.'],
      ['مخطط', 'بيئة تشغيل مستضافة يمكنك تشغيلها من هذا الموقع العام غير متاحة.']
    ]
  },
  approvals: {
    title: 'راجع الإجراءات المؤثرة',
    description: 'يمكن أن يطلب ORIENT قرار المالك قبل أن تنفّذ الأدوات المصرّح بها إجراءً مؤثرًا.',
    sections: [
      ['قبل القرار', 'راجع الخطوات المقترحة والملفات أو الأدوات المعنية والهدف المطلوب. لا تمنح الموافقة أذونات لم تكن متاحة للأداة.'],
      ['بعد القرار', 'افحص حالة المهمة والأحداث المسجلة لمعرفة ما نُفّذ فعلًا. قبول الطلب لا يثبت اكتمال التنفيذ.'],
      ['دليل مسجل', 'يعرض التسجيل السابق في الصفحة الرئيسية فحصًا محليًا مكتملًا لمشروع المالك للقراءة فقط، وليس إجراءً مؤثرًا أو قرار الموافقة عليه. يستخدم تسجيل المساعد الشخصي حسابًا محليًا عاديًا. استخدم المحرّك المحلي للاطلاع على مسارات الموافقة المدعومة.']
    ]
  },
  android: {
    title: 'ORIENT على أندرويد',
    description: 'تطبيق مرافق مكتوب بلغة Kotlin لخدمة ORIENT التي تعمل على جهاز أندرويد نفسه.',
    sections: [
      ['متاح في الكود', 'سجّل الدخول إلى الخدمة المحلية وأرسل المهام المدعومة وافحص حالة التنفيذ. يمكن للتطبيق إحالة إجراء اتصال إلى تطبيق الهاتف.'],
      ['مخطط ولم يُنفّذ', 'وكيل يعمل في الخلفية وربط أدوات إضافية بالجهاز غير متاحين. التطبيق المرافق لا يسجل المكالمات ولا يرسل الرسائل.']
    ]
  },
  about: {
    title: 'عن ORIENT',
    description: 'بيئة تشغيل شخصية للذكاء الاصطناعي يطوّرها مساهمو ORIENT بصورة علنية.'
  },
  connect: {
    title: 'وصّل جهازك',
    description: 'اتصل بنواة تشغيل ORIENT على الجهاز اللي بتستخدمه دلوقتي.',
    permission: 'ممكن يطلب Chrome إذن الاتصال المحلي بالجهاز. ده طبيعي.',
    install: 'ثبّت نواة التشغيل وشغّلها',
    localPairing: 'افتح شاشة الاقتران المحلية واعمل رمز لمرة واحدة',
    approve: 'اكتب الرمز، وبعدها وافق على المتصفح من شاشة الاقتران المحلية.',
    code: 'رمز الاقتران من ستة أرقام',
    disconnect: 'افصل الجهاز',
    noScript: 'فعّل JavaScript للاتصال بنواة التشغيل.'
  },
  install: {
    title: 'ثبّت ORIENT على جهازك',
    description: 'شغّل نسخة التطوير محليًا باستخدام Node.js 22 أو إصدار أحدث، مع npm.',
    setup: 'ثبّت وشغّل',
    instructions: `نفّذ الأوامر التالية في طرفية تدعم Bash. اختر كلمة مرور مؤقتة غير شائعة من ${MIN_OWNER_PASSWORD_LENGTH} حرفًا على الأقل. راجع دليل إعداد المالك للإصدار الذي تثبّته. عنوان البريد يُستخدم معرّفًا لتسجيل الدخول المحلي.`,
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
    description: 'كيف يتعامل الموقع العام وبيئة تشغيل ORIENT المحلية مع المعلومات.'
  },
  terms: {
    title: 'شروط الاستخدام',
    description: 'شروط استخدام الموقع العام لORIENT وتجربة نسخة التطوير.'
  }
};

module.exports = { content: { en, ar }, repository, installCommands };
