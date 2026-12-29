'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const copyAnswerApp = require('../helpers/copy-answer-app');

const expectedInputs = ['app.js', 'package.json', 'server.js', 'src', 'website'];

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-answer-isolation-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'source');
  const project = path.join(root, 'project');
  for (const name of ['app.js', 'server.js', 'package.json', 'src/core/sample.js', 'website/index.html',
    'trial-temp/live.db', 'unrelated/file', '.env', 'data/private', '.orient-data/owner.json']) {
    const file = path.join(source, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, name);
  }
  return { source, project };
}

test('answer app copy excludes unrelated workspaces and private data', t => {
  const { source, project } = fixture(t);
  copyAnswerApp(source, project);
  assert.deepEqual(fs.readdirSync(project).sort(), expectedInputs);
  assert.equal(fs.readFileSync(path.join(project, 'src/core/sample.js'), 'utf8'), 'src/core/sample.js');
  assert.equal(fs.readFileSync(path.join(project, 'website/index.html'), 'utf8'), 'website/index.html');
});

test('copy visits only runtime inputs and never traverses the repository root', t => {
  const { source, project } = fixture(t);
  const copy = t.mock.method(fs, 'cpSync');
  copyAnswerApp(source, project);
  const inputs = copy.mock.calls.map(call => path.relative(source, call.arguments[0]));
  assert.ok(!inputs.includes(''), 'copy must never start at the source root');
  assert.deepEqual(inputs.sort(), expectedInputs);
});

test('missing required application files still fail the copy', t => {
  const { source, project } = fixture(t);
  fs.unlinkSync(path.join(source, 'server.js'));
  assert.throws(() => copyAnswerApp(source, project), { code: 'ENOENT' });
});
