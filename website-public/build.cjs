'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { content, repository, installCommands } = require('./content.cjs');
const { renderHome } = require('./home.cjs');

const defaultSiteUrl = 'https://orient-os.github.io/Orient/';
const pages = ['home', 'product', 'approvals', 'privacy', 'android', 'install', 'connect', 'about', 'terms', 'reports', 'contact'];
const assets = [
  'orient-logo.svg', 'social.png', 'workbench-audit.webp', 'workbench-recording.mp4', 'workbench-recording.webm',
  'personal-assistant.webp', 'personal-recording.mp4', 'personal-recording.webm',
  'instrument-sans.woff2', 'instrument-sans-OFL.txt',
  'ibm-plex-arabic-400.woff2', 'ibm-plex-arabic-600.woff2', 'ibm-plex-arabic-OFL.txt'
];

function escape(value) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

function route(language, page) {
  return [language === 'ar' ? 'ar' : '', page === 'home' ? '' : page].filter(Boolean).join('/');
}

function render(language, page, siteUrl) {
  const strings = content[language];
  const { labels, navigation } = strings;
  const info = strings[page];
  const other = language === 'ar' ? 'en' : 'ar';
  const currentRoute = route(language, page);
  const prefix = currentRoute ? '../'.repeat(currentRoute.split('/').length) : './';
  const relative = (id, lang = language) => {
    const target = route(lang, id);
    return prefix + (target ? target + '/' : '');
  };
  const canonical = (lang, id) => new URL(relativeToRoot(route(lang, id)), siteUrl).href;
  const link = (id) => `<a href="${relative(id)}"${page === id ? ' aria-current="page"' : ''}>${navigation[id]}</a>`;
  const title = info.title + ' | ORIENT';
  const projectLink = (url, caption) => `<a class="text-link" href="${url}">${caption}</a>`;
  const allLinks = pages.map(link).join('');
  const preload = (language === 'ar'
    ? ['ibm-plex-arabic-600.woff2', 'ibm-plex-arabic-400.woff2', 'instrument-sans.woff2']
    : ['instrument-sans.woff2'])
    .map(font => `<link rel="preload" href="${prefix}assets/${font}" as="font" type="font/woff2" crossorigin>`).join('\n  ');
  let main;

  if (page === 'home') {
    main = renderHome(language, info, relative, prefix, escape);
  } else if (page === 'connect') {
    main = `<article class="document">
  <header><h1>${escape(info.title)}</h1><p class="lead">${escape(info.description)}</p></header>
  <section>
    <p>${escape(info.permission)}</p>
    <ol><li><a href="${relative('install')}">${escape(info.install)}</a></li>
      <li><a href="http://127.0.0.1:8080/runtime/pairing" target="_blank" rel="noopener noreferrer">${escape(info.localPairing)}</a></li>
      <li>${escape(info.approve)}</li></ol>
    <form id="runtime-connect-form" class="actions">
      <label for="runtime-pairing-code">${escape(info.code)}</label>
      <input id="runtime-pairing-code" type="text" inputmode="numeric" dir="ltr"
        pattern="[0-9]{6}" maxlength="6" autocomplete="off" required>
      <button class="primary" id="runtime-connect-button" type="submit" disabled>${escape(info.title)}</button>
      <button id="runtime-disconnect-button" type="button" hidden>${escape(info.disconnect)}</button>
    </form>
    <p id="runtime-connect-status" role="status" aria-live="polite"></p>
    <noscript><p>${escape(info.noScript)}</p></noscript>
  </section>
</article>`;
  } else {
    const sections = page === 'install'
      ? `<section><h2>${info.setup}</h2><p>${info.instructions}</p>
        <pre dir="ltr" tabindex="0" aria-label="${language === 'ar' ? 'أوامر التثبيت والتشغيل' : 'Installation and startup commands'}"><code>${escape(installCommands)}</code></pre></section>
      <section><h2>${info.connect}</h2><p>${escape(info.signIn).replace('http://127.0.0.1:8080/auth?mode=owner', '<code dir="ltr">http://127.0.0.1:8080/auth?mode=owner</code>')}</p>
        <p class="local-note">${info.local}</p>${projectLink(repository + '/blob/main/docs/security/OWNER-IDENTITY-BOOTSTRAP.md', info.docs)}</section>`
      : Array.isArray(info.sections)
        ? info.sections.map(([heading, copy]) => `<section><h2>${escape(heading)}</h2><p>${escape(copy)}</p></section>`).join('')
        : fs.readFileSync(path.join(__dirname, 'documents', language, page + '.html'), 'utf8')
        .replace(/href="([a-z]+)\.html(#[^"]*)?"/g, (_, target, fragment = '') => {
          if (!pages.includes(target)) throw new Error('Unknown public page: ' + target);
          return `href="${relative(target)}${fragment}"`;
        })
        .replaceAll('href="#main"', 'href="#content"')
        .replaceAll(' ↗', '');
    main = `<article class="document">
  <header><h1>${escape(info.title)}</h1><p class="lead">${escape(info.description)}</p></header>
  <div class="document-sections">${sections}</div>
</article>`;
  }

  return `<!doctype html>
<html lang="${language}" dir="${language === 'ar' ? 'rtl' : 'ltr'}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="theme-color" content="#ffffff">
  ${page === 'connect' ? `<meta http-equiv="Content-Security-Policy" content="default-src 'self'; connect-src http://127.0.0.1:8080; object-src 'none'; base-uri 'none'; form-action 'none'">
  <meta name="referrer" content="no-referrer">` : ''}
  <meta name="description" content="${escape(info.description)}">
  <title>${escape(title)}</title>
  <link rel="canonical" href="${canonical(language, page)}">
  <link rel="alternate" hreflang="en" href="${canonical('en', page)}">
  <link rel="alternate" hreflang="ar" href="${canonical('ar', page)}">
  <link rel="alternate" hreflang="x-default" href="${canonical('en', page)}">
  <meta property="og:type" content="website">
  <meta property="og:site_name" content="ORIENT">
  <meta property="og:title" content="${escape(title)}">
  <meta property="og:description" content="${escape(info.description)}">
  <meta property="og:url" content="${canonical(language, page)}">
  <meta property="og:image" content="${new URL('assets/social.png', siteUrl).href}">
  <meta property="og:image:alt" content="ORIENT">
  <meta property="og:image:width" content="1200">
  <meta property="og:image:height" content="630">
  <link rel="icon" type="image/svg+xml" href="${prefix}assets/orient-logo.svg">
  ${preload}
  <link rel="stylesheet" href="${prefix}assets/instrument.css">
  ${page === 'home' ? `<script defer src="${prefix}assets/demo.js"></script>` : ''}
  ${page === 'connect' ? `<script defer src="${prefix}assets/browser-runtime-client.js"></script>` : ''}
</head>
<body>
  <a class="skip" href="#content">${labels.skip}</a>
  <header class="site-header">
    <div class="shell bar">
      <a class="brand" href="${relative('home')}" aria-label="ORIENT"><img src="${prefix}assets/orient-logo.svg" width="34" height="34" alt=""><bdi>ORIENT</bdi></a>
      <nav aria-label="${labels.nav}">${allLinks}</nav>
      <a class="language" lang="${other}" hreflang="${other}" href="${relative(page, other)}">${other === 'ar' ? 'العربية' : 'English'}</a>
    </div>
  </header>
  <main class="shell" id="content">${main}</main>
  <footer class="site-footer">
    <div class="shell footer-inner"><span>${labels.contributors}</span>
      <nav aria-label="${labels.footer}">${allLinks}</nav></div>
  </footer>
</body>
</html>
`;
}

function relativeToRoot(directory) {
  return directory ? directory + '/' : './';
}

function renderNotFound(siteUrl) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex">
  <base href="${escape(siteUrl.href)}">
  <title>Page not found | ORIENT</title>
  <link rel="preload" href="./assets/instrument-sans.woff2" as="font" type="font/woff2" crossorigin>
  <link rel="preload" href="./assets/ibm-plex-arabic-400.woff2" as="font" type="font/woff2" crossorigin>
  <style>
    @font-face { font-family: Instrument Sans; src: url("./assets/instrument-sans.woff2") format("woff2"); font-weight: 400 700; font-display: swap; }
    @font-face { font-family: IBM Plex Sans Arabic; src: url("./assets/ibm-plex-arabic-400.woff2") format("woff2"); font-weight: 400; font-display: swap; }
    html { color-scheme: light; background: #fff; color: #17191a; font-family: Instrument Sans, system-ui, sans-serif; }
    :lang(ar) { font-family: IBM Plex Sans Arabic, Instrument Sans, system-ui, sans-serif; }
    main { max-width: 34rem; margin: 12vh auto; padding: 1.75rem; border: 1px solid #687367; }
    .status { color: #365d25; font-family: monospace; }
    a { color: inherit; text-underline-offset: .2em; }
    a:focus-visible { outline: 2px solid #365d25; outline-offset: .25rem; }
  </style>
</head>
<body>
  <main>
    <p class="status">404</p>
    <h1>Page not found</h1>
    <p>The address may have changed. <a href="./">Go to the English homepage</a>.</p>
    <p lang="ar" dir="rtl">هذه الصفحة غير موجودة. <a href="./ar/">انتقل إلى الصفحة الرئيسية بالعربية</a>.</p>
  </main>
</body>
</html>
`;
}

function build(output, deploymentUrl = process.env.ORIENT_SITE_URL || defaultSiteUrl) {
  const siteUrl = new URL(deploymentUrl);
  if (siteUrl.protocol !== 'https:' || siteUrl.username || siteUrl.password || siteUrl.search || siteUrl.hash) {
    throw new TypeError('ORIENT_SITE_URL must be an HTTPS site address without credentials, query parameters or a fragment');
  }
  if (!siteUrl.pathname.endsWith('/')) siteUrl.pathname += '/';

  fs.mkdirSync(output);
  for (const language of Object.keys(content)) {
    for (const page of pages) {
      const directory = path.join(output, route(language, page));
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(path.join(directory, 'index.html'), render(language, page, siteUrl));
    }
  }
  const assetOutput = path.join(output, 'assets');
  fs.mkdirSync(assetOutput);
  for (const file of assets) {
    fs.copyFileSync(path.join(__dirname, 'assets', file), path.join(assetOutput, file));
  }
  for (const name of ['instrument.css', 'demo.js', 'browser-runtime-client.js']) {
    fs.copyFileSync(path.join(__dirname, name), path.join(assetOutput, name));
  }
  fs.writeFileSync(path.join(output, '404.html'), renderNotFound(siteUrl));
  fs.writeFileSync(path.join(output, '.nojekyll'), '');
}

if (require.main === module) build(path.resolve(process.argv[2] || 'dist-pages'));

module.exports = { build };
