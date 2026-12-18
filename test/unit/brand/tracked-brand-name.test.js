'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.join(__dirname, '..', '..', '..');
const legacyForms = [
  ['ORIENT', 'ONE'].join(' '),
  ['ORIENT', 'ONE'].join('-'),
  ['ORIENT', 'ONE'].join(''),
  ['أورينت', 'ون'].join(' ')
];
const legacyPattern = new RegExp(legacyForms.map((form) => form.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'gi');
const approvedLegacyReferences = new Map([
  ['.github/workflows/strict-ci.yml', [['ORIENT', 'ONE', 'AUDIT', 'PACKAGE'].join('-')]],
  ['docs/operations/ANDROID-REAL-DEVICE-RELEASE-GATE.md', [['orient', 'one', 'android', 'debug', 'apk'].join('-')]],
  ['docs/architecture/ORION-AI-1-ADOPTION-TRACEABILITY.md', [`docs/RFC-001-${['orient', 'one'].join('-')}-v0.1.md`]]
]);

test('tracked paths and files contain no unapproved legacy product-name forms', () => {
  const trackedPaths = execFileSync('git', ['ls-files', '-z'], { cwd: root })
    .toString('utf8')
    .split('\0')
    .filter(Boolean);
  const violations = [];

  for (const relativePath of trackedPaths) {
    const absolutePath = path.join(root, relativePath);
    const content = fs.readFileSync(absolutePath).toString('utf8');
    let scanned = `${relativePath}\n${content}`;
    for (const approvedReference of approvedLegacyReferences.get(relativePath) || []) {
      scanned = scanned.split(approvedReference).join('');
    }
    for (const match of scanned.matchAll(new RegExp(legacyPattern.source, 'gi'))) {
      violations.push({ path: relativePath, form: match[0] });
    }
  }

  assert.deepEqual(violations, [], 'all tracked paths and file contents must use the current product name');
});

test('Android companion uses the ORIENT package identity in configuration and Kotlin sources', () => {
  const gradle = fs.readFileSync(path.join(root, 'android', 'app', 'build.gradle.kts'), 'utf8');
  assert.match(gradle, /namespace\s*=\s*"com\.orient\.companion"/);
  assert.match(gradle, /applicationId\s*=\s*"com\.orient\.companion"/);

  const trackedPaths = execFileSync('git', ['ls-files', '-z'], { cwd: root })
    .toString('utf8')
    .split('\0')
    .filter(Boolean);
  const kotlinPaths = trackedPaths.filter((relativePath) =>
    relativePath.startsWith('android/app/src/') && relativePath.endsWith('.kt')
  );
  assert.ok(kotlinPaths.length > 0, 'Android Kotlin sources must remain tracked');

  for (const relativePath of kotlinPaths) {
    assert.match(relativePath, /^android\/app\/src\/(?:main|test)\/java\/com\/orient\/companion\//);
    const source = fs.readFileSync(path.join(root, relativePath), 'utf8');
    assert.match(source, /^package com\.orient\.companion$/m, relativePath);
  }
});

test('visible ORIENT page titles use the current product name', () => {
  for (const relativePath of [
    'website/index.html',
    'src/interfaces/http/dashboard.html',
    'src/interfaces/http/owner-dashboard.html'
  ]) {
    const html = fs.readFileSync(path.join(root, relativePath), 'utf8');
    const title = html.match(/<title>([\s\S]*?)<\/title>/i);
    assert.ok(title, `${relativePath} must include a title`);
    assert.match(title[1], /ORIENT/, relativePath);
  }
});

test('generated public website uses the ORIENT wordmark', () => {
  const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-public-brand-'));
  try {
    const output = path.join(temporaryRoot, 'site');
    require(path.join(root, 'website-public', 'build.cjs')).build(output);
    const homepage = fs.readFileSync(path.join(output, 'index.html'), 'utf8');
    assert.match(homepage, /<bdi>ORIENT<\/bdi>/);
  } finally {
    fs.rmSync(temporaryRoot, { recursive: true, force: true });
  }
});
