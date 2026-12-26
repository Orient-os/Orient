'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { validateLocalRuntimeRequest } = require('../browser-runtime-origin-policy');

const files = new Map([
  ['index.html', 'text/html; charset=utf-8'],
  ['style.css', 'text/css; charset=utf-8'],
  ['ui.js', 'application/javascript; charset=utf-8'],
  ['symbols.js', 'application/javascript; charset=utf-8'],
  ['app.webmanifest', 'application/manifest+json'],
  ['icon-192.png', 'image/png'],
  ['icon-512.png', 'image/png'],
  ['fonts/LICENSE', 'text/plain; charset=utf-8'],
  ['LICENSE-lucide', 'text/plain; charset=utf-8']
]);
for (const script of ['arabic', 'latin']) {
  for (const weight of [400, 500, 600, 700]) {
    files.set(`fonts/ibm-plex-sans-arabic-${script}-${weight}-normal.woff2`, 'font/woff2');
  }
}
const urls = new Map(
  [...files.keys()].map((name) => [name === 'index.html' ? '/assistant' : '/assistant/' + name, name])
);
const cache = new Map();

module.exports = function serve(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'none'; script-src 'self'; img-src 'self'; connect-src 'self'; style-src 'self'; font-src 'self'; manifest-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'"
  );
  if (!validateLocalRuntimeRequest(req).ok) {
    res.writeHead(403);
    res.end();
    return;
  }
  if (req.method !== 'GET') {
    res.writeHead(405, { Allow: 'GET' });
    res.end();
    return;
  }
  const file = urls.get(req.url);
  if (!file) {
    res.writeHead(404);
    res.end();
    return;
  }
  if (!cache.has(file)) cache.set(file, fs.readFileSync(path.join(__dirname, file)));
  res.writeHead(200, { 'Content-Type': files.get(file) });
  res.end(cache.get(file));
};
