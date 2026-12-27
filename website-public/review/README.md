# ORIENT public website · redesign verification

هذا التقرير للمراجعة في المستودع، ولا يدخل في ملفات الموقع المنشورة. التغيير
للموقع العام فقط: لا تغييرات على محرّك التشغيل أو واجهته المحلية أو أندرويد،
ولا إعدادات نشر أو مفاتيح أو خدمات جديدة.

## الملفات

| المسار | التغيير |
| --- | --- |
| [build.cjs](../build.cjs)، [content.cjs](../content.cjs) | ١٠ صفحات في كل لغة، تنقّل وفوتر موحّدان، اتجاه اللغة، تحميل مسبق للخطوط، وروابط نسبية تحت مسار GitHub Pages. الدليل يحتفظ بالرابط `/install/`. |
| [home.cjs](../home.cjs)، [instrument.css](../instrument.css) | الصفحة العامة المبنية على التصميم المتفق عليه، لقطة حقيقية في الكارت الأخضر، وثلاث بطاقات بنصوص وروابط فعلية بدل عناصر فارغة. |
| [demo.js](../demo.js) | إدخال نص أو اختيار مثال، خطة واحدة، موافقة أو رفض، تحديث الخطوات بالتتابع ثم إيصال. البيانات التجريبية تبقى في الذاكرة، ولا ترسل الشبكة طلبًا من الشات. |
| [documents/](../documents/) | الحفاظ على النصوص القائمة، توحيد الاسم وتوضيح حدود محاكاة الموقع في الخصوصية. |
| [assets/](../assets/) | Instrument Sans وIBM Plex Sans Arabic (400/600) محليان مع رخصتي OFL. IBM Plex Sans Arabic من Fontsource 5.3.1. تحديث صورة المشاركة، وإضافة لقطة Workbench وتسجيل MP4. |
| [public-site.browser.test.js](../../test/browser/public-site.browser.test.js) | تغطية الروابط، المقاسات، الخطوط، الصفحات العامة فقط، مساري المحاكاة ونافذة التسجيل في اللغتين. |

## الأدلة المرئية

- [كل الصفحات على 1440px](pages-1440.webp) و[كل الصفحات على 390px](pages-390.webp)، باللغتين.
- [الرئيسية على الكمبيوتر](homepage-desktop.webp) و[نافذة التسجيل](recording-desktop.webp).
- [انتظار القرار على الموبايل بالعربي](approval-mobile-ar.webp)،
  [إيصال اكتمال المحاكاة](receipt-mobile-ar.webp)، و[إيصال الرفض](denied-mobile-ar.webp).

اللقطة مأخوذة من Workbench المحلي بعد اكتمال فحص للقراءة فقط. ملف MP4 مدته
**15.000 ثانية**، معاد ترميزه من لقطات Chromium الفعلية لنفس التجربة على
[`0ae1665`](https://github.com/Orient-os/Orient/commit/0ae166508ef36f5ff0d1d456a63bc929f1d85d35)،
وتسميات قصيرة توضح مراحلها. ليست اللقطات من المحاكاة العامة، ولا تُظهر تعديل
ملف أو تشغيلًا مستضافًا. التسجيل صامت، وملخص الأحداث متاح كنص قرب المشغّل.

## التحقق

- فتح 20 صفحة على عرضي 1440 و390 في Chromium (40 حالة). تحقّق القياس من
  عدم وجود تمرير أفقي على الصفحة؛ بلوك أوامر التثبيت قابل للتمرير والتركيز
  بالكيبورد. راجعت اللقطات اتجاه النص، اتصال الحروف العربية،
  التنقل والفوتر، وبروز موافقة المحاكاة وإيصالها.
- 8 اختبارات Playwright تشمل العرض من دون JavaScript، الروابط الداخلية،
  التنقل بين اللغات، مساري الموافقة والرفض لكل لغة، وعزل صفحات المالك
  والتسجيل من الناتج العام. فحص إضافي شغّل ملف MP4 بالفعل وتحقق من مدته.
- 44 معاينة آلية (40 صفحة/قياسًا + أربع حالات للعرض والتسجيل) بـ
  axe-core 4.14.1، دون مخالفات آلية في الفحص المستخدم. أقل نسبة للنصوص
  المرئية على الألوان المسطحة المحسوبة: **7.10:1**، فوق شرط 4.5:1.
  لا يُستخدم الأخضر المحدد كنص؛ العناوين بلون الحبر. هذا تقرير فحص وليس
  شهادة وصول كاملة أو اختبار قارئ شاشة يدوي.
- لا يظهر الاسم الإنجليزي القديم في HTML المبني، ولا تُضاف واجهة التشغيل
  أو تقارير المراجعة إلى ناتج النشر. إمكانيات أندرويد غير المتاحة موضّحة
  بصفتها مخططة، وليست وعودًا.
- فحص الروابط الخارجية الاختياري محليًا حصل على **503** من بوابة الشبكة عند
  رابط GitHub الرئيسي. الروابط الداخلية اجتازت الفحص ولم يُتجاوز شرط الفحص
  الخارجي في CI.

```sh
node website-public/build.cjs dist-pages
node --test test/browser/public-site.browser.test.js
```

## تحديث الديمو — تسجيل محلي حقيقي (٢٥ ديسمبر ٢٠٢٦)

القسم أعلاه سجل تاريخي لإعادة التصميم السابقة، وليس دليلًا على حالة الديمو
الحالي. استُبدلت المحاكاة والتسجيل القديم في الصفحة الرئيسية بتسجيل حقيقي
ودليل ثابت من المهمة المسجلة نفسها. لا يوجد إدخال مهمة أو تنفيذ أو موافقة
وهمية في الصفحة العامة. صفحة Connect المستقلة تحتفظ بالاقتران المحلي
الصريح القائم؛ لا يُقدَّم محرّك مستضاف أو تشغيل مهمة من الموقع العام.

### مصدر التسجيل وما حدث فعلًا

- نسخة المصدر المغلقة:
  [`dc9fe2046941da5e78a411ea47d0f4525acd69b7`](https://github.com/Orient-os/Orient/commit/dc9fe2046941da5e78a411ea47d0f4525acd69b7)،
  الشجرة `51d22c7a52049d58beb0d2d856186bcca31ef9c3`. نسخة محلية معزولة،
  Node 24.24.0 وChromium 158.0.8127.0، تخزين JSON، ومزوّد النموذج `none`.
- تسجيل دخول المالك وتغيير كلمة المرور المؤقتة تمّا من الواجهة الفعلية
  ببيانات اختبار خاصة بالنسخة المعزولة. بدأ تسجيل Playwright المستمر بعد
  المصادقة والتغيير، وليس في شاشة الدخول. لا حساب حقيقي أو بيانات دخول
  في الوسائط المنشورة؛ لا واجهة API وهمية.
- أُرسلت مهمة فحص المشروع للقراءة فقط بالفعل من Workbench. معرّفها
  `5935105d-d276-4c42-9df4-4e394ae79b10`، واكتمالها الفعلي
  `2026-12-25T22:30:55.942Z`. استجابة الإنشاء 201، التفاصيل 200،
  والأحداث 200. رصد الملخص `src/` و`test/` و`AGENT.md` و`.git`
  وملف تعريف مشروع مدعوم. أعادت واجهة الأحداث **37** حدثًا، منها
  `execution.step.completed` و`execution.completed`.
- عُرضت المهمة من القائمة بعد إعادة تحميل الصفحة. سجل التنفيذ المحلي
  المحفوظ أثبت خطوة `project.audit` واحدة مكتملة، مع
  `modificationAllowed=false` و`commandExecutionAllowed=false`.
  لم تُشغّل المهمة الاختبارات أو البناء. لم تتغير الملفات المتتبعة،
  ولم تظهر أخطاء صفحة أو محاولات طلب متصفح غير محلية، وتوقف المحرّك
  بصورة سليمة (exit 0).
- [التسجيل MP4](../assets/workbench-recording.mp4) هو تسجيل Playwright
  مستمر فعلي (ليست صورًا مجمعة)، 25 إطارًا/ثانية، 1600×1300 و15.920 ثانية.
  حُوّل ملف WebM الأصلي مباشرة إلى H.264 صامت، دون قص أو تركيب أو موسيقى.
  بصمة WebM الأصلي SHA-256:
  `5eb17aeee37887ce9f0a2f3d79d83712364af57cf1d1c945c2da71452c6f573f`.
  بصمة MP4: `e1937d44ad88a8bf0d27df34c814a3e7ed3aaed5d64ec109138e3551082421ef`.
  [لقطة Workbench](../assets/workbench-audit.webp) مأخوذة من الواجهة
  الفعلية لنفس المهمة، وبصمتها
  `f15d8e26a2144fabd9f68231a8dcb49d81d6bcc41b861c3eb6b49a1de70dee03`.
  ثبت فك ترميز MP4 بالكامل وتشغيله في Chromium. يعرض التسجيل حالة
  المهمة والملخص؛ قائمة أنواع الأحداث المذكورة أعلاه من الاستجابة الفعلية،
  وليست ادعاء بأن كل حدث ظاهر في الفيديو.
- اختبار التكامل المحلي المستقل لنفس نسخة المصدر
  `node --test test/integration/app-project-audit-summary.integration.test.js`
  نجح 4/4 (exit 0، دون skip). هذا اختبار منفصل عن مهمة الفحص المسجلة.

### التحقق من الموقع المحدث

- لم يتغيّر كود المحرّك أو الواجهة المحلية أو إعدادات النشر. ناتج البناء
  ما زال يقتصر على الصفحات العامة والأصول المسموح بها.
- أعيد تشغيل اختبار المتصفح العام الفعلي
  `node --test test/browser/public-site.browser.test.js`
  باستخدام Chromium 158.0.8127.0 المحلي: 9/9، صفر fail، صفر skip
  (exit 0). شمل 22 صفحة باللغتين والمقاسين 390 و1440، والتحقق من
  الروابط الداخلية والخطوط والاتجاه وعدم تجاوز العرض، وصفحة Connect
  واختبار CORS القائم. تحقق اختبار الديمو الجديد من بصمتي الوسائط،
  وظهور المصدر والتاريخ والمعرّف وحدود الدليل الفعلي، وعدم وجود أزرار
  لتنفيذ مهمة أو الموافقة عليها، وتشغيل الفيديو وإغلاقه بالكيبورد
  واستعادة التركيز، وعدم صدور طلبات غير GET لملف الفيديو عند تشغيله.
- لقطات تحقق مرئية محلية للرئيسية والنافذة على المقاسين في اللغتين،
  وقياس عدم تجاوز العرض، أُعدت في حزمة المراجعة خارج المستودع.
  لم تُعَد اختبارات axe التاريخية أو فحص الروابط الخارجية الاختياري.
  لا يدّعي هذا الفحص دعم كل الأجهزة أو أمان المحرّك أو استضافة AI حية.

### توافق ترميز التسجيل (تحديث #557)

- مصدر الفيديو نفسه دون إعادة تسجيل أو قص أو تركيب. Chromium في بيئة
  CI (Playwright 1.55) لم يدعم H.264 High؛ لذلك أصبح
  [WebM/VP9](../assets/workbench-recording.webm) الخيار الأول، مع الإبقاء
  على [MP4/H.264](../assets/workbench-recording.mp4) الأصلي دون تعديل
  كخيار احتياطي وفق نتيجة `canPlayType`. لا تُطلب وسائط التسجيل قبل
  اختيار المشاهدة؛ وتُحرَّر عند إغلاق النافذة.
- حُوّل ملف التسجيل الأصلي VP8 مباشرة إلى VP9 Profile 0 (صامت)
  باستخدام FFmpeg 7.1.6 بالأمر التالي (مسارات توضيحية):

  ```sh
  ffmpeg -i original.webm -map 0:v:0 -an -c:v libvpx-vp9 \
    -pix_fmt yuv420p -crf 24 -b:v 0 -deadline good -cpu-used 4 \
    -row-mt 1 -threads 4 workbench-recording.webm
  ```

  بصمة WebM الجديد SHA-256:
  `4826cb0a6ac635c26618b9c6e3373e3fd7f12611e2617f6166b18925e030466b`.
  تحقق FFprobe من 398 إطارًا و25 إطارًا/ثانية و1600×1300 و15.920 ثانية
  دون مسار صوتي؛ نجح فك الترميز الكامل. لا يتغير دليل المهمة أو بصمة
  MP4 أو صورة Workbench أعلاه.

## Personal assistant demo — 26 December 2026

Separate, real local ordinary-user recording from source revision
[`124ffb14eff30964345474c0d7b23563c23daa15`](https://github.com/Orient-os/Orient/commit/124ffb14eff30964345474c0d7b23563c23daa15)
(tree `a87a1163aabcbf975ec78307929912a34b8b44d0`), completed
2026-12-26 11:28:13 UTC. This is not the historical owner audit described
above; no owner task ID, execution event or receipt is assigned to the
personal workflow.

- Clean disposable checkout, Node 24.24.0, Chromium 158.0.8127.0,
  JSON persistence, canonical loopback Runtime, model provider `none`,
  `ORIENT_ANSWER_ONLY_ENABLED=1`, `ORIENT_PERSONAL_UI_ENABLED=1`.
  The feature is Linux JSON/SQLite only; this recording exercises JSON.
- Real `/assistant` UI registered a fictional local ordinary account
  with a random disposable password (masked by the UI); saved a fictional
  workshop note, found the exact quoted source line, opened the source,
  saved a dated three-item checklist, marked one item complete, and
  showed the same completion after page reload. Registration HTTP 201;
  actual subsequent local workspace requests returned success. No mocked
  responses, external model, cloud sync, physical-device acceptance,
  arbitrary filesystem access or execution of owner-only tasks.
- Native Playwright continuous capture, 1440×900, 25fps, 620 frames,
  24.800 seconds, no audio, compositing or cuts. Original VP8 recording
  SHA-256 `87737141674cf4275e8754a7a78d000fa7826897cc2c53c60a3bb250f34bde7b`.
  Direct FFmpeg conversion to VP9 Profile 0 and H.264 High; both fully decode,
  same dimensions/duration.
- [WebM/VP9](../assets/personal-recording.webm), SHA-256
  `3fa4db1a2451fb1c5b84b64fdea33f90f111dd126916ff8232a275ab53dea6b9`;
  [MP4 fallback](../assets/personal-recording.mp4), SHA-256
  `4fb5229f1b6845ced5e50cd9906bafd6dc0ee70bc4b0c462366c654b870e4a3c`;
  [actual excerpt still](../assets/personal-assistant.webp), SHA-256
  `2c38b2ca4ab2472b1d52af94527c2515905c7dcbb480a08f0f57cfd82c73ce95`.
- Browser non-loopback request attempts = 0; page errors = 0; actual
  Runtime graceful exit = 0. No tracked application source changed by
  capture. Only synthetic, non-sensitive content appears in the footage.
  The public website plays recordings and never submits these actions.
- Existing personal assistant/workspace/crash/continuity/task-admission
  tests on the exact recorded revision: **50/50**, no failures or skips,
  exit 0. These tests are separate from the recorded task.

### حدود الدليل الجديد

- التسجيل للمساعد المحلي التجريبي على نسخة المصدر المذكورة، بحساب
  عادي وبيانات خيالية. سجلنا حفظ ملاحظة والبحث عن اقتباس دقيق وفتح
  مصدره، وقائمة مؤرخة وحالة إنجاز محفوظة بعد إعادة التحميل.
- يتطلب المسار المحلي `/assistant` الخيارين
  `ORIENT_ANSWER_ONLY_ENABLED=1` و`ORIENT_PERSONAL_UI_ENABLED=1`
  على Linux مع JSON أو SQLite؛ التسجيل استخدم JSON. لا يمثل تشغيلًا
  لنموذج استدلال، ولا مزامنة سحابية أو جهازًا فعليًا آخر، ولا تنفيذًا
  لمهمة المالك. يظل تسجيل فحص المشروع التاريخي منفصلًا بمصدره وأدلته.

### Current public artifact verification

The public update preserves the earlier audit unchanged, makes the personal
recording primary, and keeps separate uniquely labelled dialogs and evidence.
New acceptance assertions failed on the old site (5 pass, 7 fail, exit 1),
then passed on the updated site (12/12, no failures or skips, exit 0).
An additional visual regression asserted at least 4.5:1 source-revision link
contrast; it failed in both languages with 1.57:1 before the CSS correction.
The final same browser suite passed again. The artifact built with the
canonical GitHub Pages URL also passed 12/12. Checks cover both recordings'
asset hashes, static GET-only homepage requests, no media preloading,
keyboard open/Escape/close and focus return, codec selection and resource
cleanup, direct links without JavaScript, and 390/1440px layouts across all
22 localized documents. No public Runtime or deployment was exercised.
The documentation/authentication guard suite passed 30/30, no skips.
