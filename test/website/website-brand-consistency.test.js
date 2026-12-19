'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..', '..');
const publicPages = [
  'website/index.html',
  'website/auth.html',
  'website/account.html',
  'website/owner.html',
  'website/dashboard.html'
];
const publicAccountPages = [
  'website/index.html',
  'website/auth.html',
  'website/account.html'
];
const legacyProductName = new RegExp(['ORIENT', 'ONE'].join(' '), 'i');

test('public account pages do not expose owner-only wording', () => {
  for (const relativePath of publicAccountPages) {
    const html = fs.readFileSync(path.join(root, relativePath), 'utf8');
    assert.doesNotMatch(html, /المالك/, relativePath + ' must not mention owner wording');
  }
});

test('public website pages use the ORIENT brand consistently', () => {
  for (const relativePath of publicPages) {
    const html = fs.readFileSync(path.join(root, relativePath), 'utf8');
    assert.doesNotMatch(html, legacyProductName, relativePath);
    assert.match(html, /ORIENT/, relativePath);
  }
});

test('contributor and security policies use the current ORIENT brand', () => {
  for (const relativePath of ['CONTRIBUTING.md', 'SECURITY.md']) {
    const document = fs.readFileSync(path.join(root, relativePath), 'utf8');
    assert.doesNotMatch(document, legacyProductName, relativePath);
  }
});
