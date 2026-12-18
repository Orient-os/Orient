'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('every external GitHub Actions dependency is pinned to a full commit SHA', () => {
  const directory = path.resolve(__dirname, '../../.github/workflows');
  const floating = [];
  let externalCount = 0;
  for (const file of fs.readdirSync(directory).filter(name => /\.ya?ml$/.test(name))) {
    const lines = fs.readFileSync(path.join(directory, file), 'utf8').split('\n');
    for (const [index, line] of lines.entries()) {
      const reference = /^\s*(?:-\s*)?uses:\s*['"]?([^\s'"#]+)/.exec(line)?.[1];
      if (!reference || reference.startsWith('./') || reference.startsWith('docker://')) continue;
      externalCount++;
      if (!/@[0-9a-f]{40}$/.test(reference)) floating.push(file + ':' + (index + 1));
    }
  }
  assert.ok(externalCount > 0);
  assert.deepEqual(floating, []);
});
