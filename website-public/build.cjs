'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { content, repository, installCommands } = require('./content.cjs');

const siteUrl = 'https://orient-os.github.io/Orient/';
const pages = ['home', 'about', 'install', 'contact', 'reports', 'privacy', 'terms'];
const assets = [
  'orient-logo.svg', 'social.png',
  'instrument-sans.woff2', 'instrument-sans-OFL.txt',
  'noto-sans-arabic.woff2', 'noto-sans-arabic-OFL.txt',
  'ibm-plex-mono.woff2', 'ibm-plex-mono-OFL.txt'
];

function escape(value) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

function route(language, page) {
  return [language === 'ar' ? 'ar' : '', page === 'home' ? '' : page].filter(Boolean).join('/');
}

function render(language, page) {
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
  const title = info.title + ' | ORIENT ONE';
  const projectLink = (url, caption) => `<a class="text-link" href="${url}">${caption} <span aria-hidden="true">↗</span></a>`;
  const diagram = strings.home.diagram;
  const footerNav = ['about', 'install', 'contact', 'reports', 'privacy', 'terms'].map(link).join('');
  let main;

  if (page === 'home') {
    main = `<section class="hero">
  <div class="hero-copy">
    <p class="status"><span class="signal" aria-hidden="true"></span>${info.stage}</p>
    <h1>${escape(info.title)}</h1>
    <p class="lead">${escape(info.description)}</p>
    <div class="actions"><a class="primary" href="${relative('about')}">${labels.try} <span aria-hidden="true">↗</span></a>
      ${projectLink(repository, labels.repo)}</div>
  </div>
  <figure class="instrument">
    <figcaption><span>${diagram.caption}</span><span class="instrument-local"><span class="signal" aria-hidden="true"></span>${diagram.local}</span></figcaption>
    <ol class="trace">
      ${[diagram.input, diagram.plan, diagram.approval, diagram.result].map((label, index) =>
    `<li><span class="trace-number" aria-hidden="true">${String(index + 1).padStart(2, '0')}</span><span>${label}</span></li>`).join('\n      ')}
    </ol>
  </figure>
</section>
<section class="capabilities">
  ${info.features.map(([heading, copy]) => `<article><h2>${heading}</h2><p>${copy}</p></article>`).join('\n  ')}
</section>`;
  } else {
    const sections = page === 'install'
      ? `<section><h2>${info.setup}</h2><p>${info.instructions}</p>
        <pre dir="ltr"><code>${escape(installCommands)}</code></pre></section>
      <section><h2>${info.connect}</h2><p>${escape(info.signIn).replace('http://127.0.0.1:8080/auth?mode=owner', '<code dir="ltr">http://127.0.0.1:8080/auth?mode=owner</code>')}</p>
        <p class="local-note">${info.local}</p>${projectLink(repository + '#first-local-run', info.docs)}</section>`
      : fs.readFileSync(path.join(__dirname, 'documents', language, page + '.html'), 'utf8')
        .replace(/href="([a-z]+)\.html(#[^"]*)?"/g, (_, target, fragment = '') => {
          if (!pages.includes(target)) throw new Error('Unknown public page: ' + target);
          return `href="${relative(target)}${fragment}"`;
        })
        .replaceAll('href="#main"', 'href="#content"');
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
  <meta name="theme-color" content="#141616">
  <meta name="description" content="${escape(info.description)}">
  <title>${escape(title)}</title>
  <link rel="canonical" href="${canonical(language, page)}">
  <link rel="alternate" hreflang="en" href="${canonical('en', page)}">
  <link rel="alternate" hreflang="ar" href="${canonical('ar', page)}">
  <link rel="alternate" hreflang="x-default" href="${canonical('en', page)}">
  <meta property="og:type" content="website">
  <meta property="og:site_name" content="ORIENT ONE">
  <meta property="og:title" content="${escape(title)}">
  <meta property="og:description" content="${escape(info.description)}">
  <meta property="og:url" content="${canonical(language, page)}">
  <meta property="og:image" content="${siteUrl}assets/social.png">
  <meta property="og:image:alt" content="ORIENT ONE">
  <meta property="og:image:width" content="1200">
  <meta property="og:image:height" content="630">
  <link rel="icon" type="image/svg+xml" href="${prefix}assets/orient-logo.svg">
  <link rel="stylesheet" href="${prefix}assets/instrument.css">
</head>
<body>
  <a class="skip" href="#content">${labels.skip}</a>
  <header class="site-header">
    <div class="shell bar">
      <a class="brand" href="${relative('home')}" aria-label="ORIENT ONE"><img src="${prefix}assets/orient-logo.svg" width="34" height="34" alt=""><bdi>ORIENT <strong>ONE</strong></bdi></a>
      <nav aria-label="${labels.nav}">${['about', 'install', 'contact'].map(link).join('')}</nav>
      <a class="language" lang="${other}" hreflang="${other}" href="${relative(page, other)}">${other === 'ar' ? 'العربية' : 'English'}</a>
    </div>
  </header>
  <main class="shell" id="content">${main}</main>
  <footer class="site-footer">
    <div class="shell footer-inner"><span>${labels.contributors}</span>
      <nav aria-label="${labels.footer}">${footerNav}</nav></div>
  </footer>
</body>
</html>
`;
}

function relativeToRoot(directory) {
  return directory ? directory + '/' : './';
}

function build(output) {
  fs.mkdirSync(output);
  for (const language of Object.keys(content)) {
    for (const page of pages) {
      const directory = path.join(output, route(language, page));
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(path.join(directory, 'index.html'), render(language, page));
    }
  }
  const assetOutput = path.join(output, 'assets');
  fs.mkdirSync(assetOutput);
  for (const file of assets) {
    fs.copyFileSync(path.join(__dirname, 'assets', file), path.join(assetOutput, file));
  }
  fs.copyFileSync(path.join(__dirname, 'instrument.css'), path.join(assetOutput, 'instrument.css'));
  fs.writeFileSync(path.join(output, '.nojekyll'), '');
}

if (require.main === module) build(path.resolve(process.argv[2] || 'dist-pages'));

module.exports = { build };
