'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

test('Temporary reporter proof', async t => {
  await t.test('TAP annotation probe names the failing test and file', () => {
    assert.fail('Intentional CI reporter probe');
  });
});
