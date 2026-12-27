'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const pages = ['', 'product/', 'approvals/', 'privacy/', 'android/', 'install/', 'connect/', 'about/', 'terms/', 'reports/', 'contact/'];
const routes = [...pages, ...pages.map(route => 'ar/' + route)];

test('the default and empty deployment settings publish the live GitHub Pages address', async () => {
  const fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'orient-pages-default-'));
  const expected = 'https://orient-os.github.io/Orient/';
  const builder = path.resolve(__dirname, '../../website-public/build.cjs');
  try {
    for (const setting of ['unset', 'empty']) {
      const env = { ...process.env };
      if (setting === 'unset') delete env.ORIENT_SITE_URL;
      else env.ORIENT_SITE_URL = '';
      const output = path.join(fixture, setting);
      execFileSync(process.execPath, [builder, output], { env });
      for (const route of routes) {
        const source = await fs.readFile(path.join(output, route, 'index.html'), 'utf8');
        const englishRoute = route.startsWith('ar/') ? route.slice(3) : route;
        assert.ok(source.includes(`rel="canonical" href="${expected + route}"`), setting + ': ' + route);
        assert.ok(source.includes(`property="og:url" content="${expected + route}"`));
        assert.ok(source.includes(`property="og:image" content="${expected}assets/social.png"`));
        assert.ok(source.includes(`hreflang="en" href="${expected + englishRoute}"`));
        assert.ok(source.includes(`hreflang="ar" href="${expected}ar/${englishRoute}"`));
        assert.ok(source.includes(`hreflang="x-default" href="${expected + englishRoute}"`));
      }
      const notFound = await fs.readFile(path.join(output, '404.html'), 'utf8');
      assert.ok(notFound.includes(`<base href="${expected}">`));
    }
  } finally {
    await fs.rm(fixture, { recursive: true, force: true });
  }
});
