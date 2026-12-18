'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const blocklist = require('../../../../src/core/security/common-passwords.json');
const { isAllowedNewPassword } = require('../../../../src/core/security/password-policy');

test('new passwords require 15 characters without composition rules', () => {
  assert.equal(isAllowedNewPassword('fourteencharsx'), false);
  assert.equal(isAllowedNewPassword('fifteenlettersx'), true);
  assert.equal(isAllowedNewPassword('  violet shrub '), true);
  assert.equal(isAllowedNewPassword('🍉'.repeat(14)), false);
  assert.equal(isAllowedNewPassword('🍉'.repeat(15)), true);
});

test('bundled common passwords and their normalized variants are rejected', () => {
  assert.ok(blocklist.length >= 10_000);
  assert.equal(new Set(blocklist).size, blocklist.length);
  assert.ok(blocklist.every(password => Array.from(password).length >= 15));
  assert.equal(isAllowedNewPassword('qwertyuiopasdfghjklzxcvbnm'), false);
  assert.equal(isAllowedNewPassword('123456789012345'), false);
  assert.equal(isAllowedNewPassword('  PASSWORDPASSWORD  '), false);
  assert.equal(isAllowedNewPassword('ｐａｓｓｗｏｒｄｐａｓｓｗｏｒｄ'), false);
});
