'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { renderPasswordPolicy } = require('../../src/core/security/password-policy');

const root = path.join(__dirname, '..', '..');
const read = relativePath => fs.readFileSync(path.join(root, relativePath), 'utf8');

test('unified owner pages use ADMIN terminology and never render fake OTP digits', () => {
  const pages = [
    'website/owner.html',
    'website/auth.html',
    'website/account.html',
    'website/dashboard.html',
    'src/interfaces/http/owner-dashboard.html'
  ];

  for (const page of pages) {
    const html = read(page);
    assert.doesNotMatch(html, /المالك|مالك/, page + ' must use الإدارة wording');
    assert.doesNotMatch(html, /\bOWNER\b/, page + ' must not use uppercase OWNER wording');
    assert.doesNotMatch(html, /class="o-otp-tile">\s*[0-9]/, page + ' must not render fake OTP digits');
  }

  for (const page of ['website/auth.html', 'website/owner.html']) {
    assert.doesNotMatch(read(page), /class="o-otp-tiles"/);
  }
  assert.match(read('website/owner.html'), /ADMIN VERIFICATION/);
  assert.match(read('website/auth.html'), /ADMIN VERIFICATION/);
  assert.match(read('website/auth.html'), /تظهر صلاحيات الإدارة/);
  assert.match(read('website/account.html'), /ADMIN CAPABILITIES/);
  assert.match(read('website/dashboard.html'), /لوحة تحكم الإدارة/);
  assert.match(read('src/interfaces/http/owner-dashboard.html'), /Admin Console/);
});

test('browser password bounds match the documented registration and owner policy from one source', () => {
  const pages = ['website/auth.html', 'website/account.html', 'website/owner.html'].map(read);
  assert.ok(pages.every(html => !/minlength="(?:15|16)"/.test(html)));
  const [auth, account, owner] = pages.map(renderPasswordPolicy);

  assert.match(auth, /id="confirmPassword"[^>]*minlength="15"/);
  assert.match(auth, /\$\('password'\)\.minLength=register\?\$\('confirmPassword'\)\.minLength:0/);
  assert.match(auth, /const minLength=\$\('confirmPassword'\)\.minLength/);
  assert.doesNotMatch(auth, /password\.length<12/);

  assert.match(account, /id="newPassword"[^>]*minlength="15"/);
  assert.match(account, /id="confirmPassword"[^>]*minlength="15"/);
  assert.match(account, /id="ownerNewPassword"[^>]*minlength="16"/);
  assert.match(account, /id="ownerConfirmPassword"[^>]*minlength="16"/);
  assert.doesNotMatch(account, /minlength="14"/);
  assert.match(account, /minLength=\$\('newPassword'\)\.minLength/);
  assert.match(account, /minLength=\$\('ownerNewPassword'\)\.minLength/);

  assert.match(owner, /id="newPassword"[^>]*minlength="16"/);
  assert.match(owner, /id="confirmPassword"[^>]*minlength="16"/);
  assert.match(owner, /استخدم 16 حرفًا على الأقل/);
  assert.match(owner, /Array\.from\(password\)\.length<\$\('newPassword'\)\.minLength/);
});

test('homepage platform heading is statically visible and animation is opt-in', () => {
  const index = read('website/index.html');

  assert.match(index, /<section class="section" id="platform"><div class="wrap"><div class="section-head">/);
  assert.match(index, /data-en="One intent\.<br>Connected capability\."/);
  assert.match(index, /\.reveal\{opacity:1;transform:none/);
  assert.doesNotMatch(index, /\.reveal\{opacity:0/);
  assert.match(index, /\.reveal\.reveal-pending\{opacity:0/);
  assert.match(index, /classList\.add\('reveal-pending'\)/);
  assert.match(index, /prefers-reduced-motion: reduce/);
});

test('browser acceptance captures desktop and mobile screenshots for every required page', () => {
  const workflow = read('.github/workflows/website-browser-acceptance.yml');
  const browserTest = read('test/browser/website-owner-screenshots.browser.test.js');

  assert.match(workflow, /test\/browser\/website-owner-screenshots\.browser\.test\.js/);
  assert.match(workflow, /path:\s*artifacts\/website-brand\//);
  for (const name of ['auth', 'auth-owner-mode', 'owner', 'account', 'index']) {
    assert.match(browserTest, new RegExp("'" + name + "-'\\s*\\+\\s*viewport\\.name"));
  }
  assert.match(browserTest, /viewport\.name/);
  assert.match(browserTest, /javaScriptEnabled:\s*false/);
});
