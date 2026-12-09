'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const logger = require('../../../../src/core/logging/logger');

test('logger persists only approved metadata fields', () => {
  const originalAppendFileSync = fs.appendFileSync;
  const originalConsoleLog = console.log;
  let persisted = '';

  fs.appendFileSync = (_file, value) => { persisted += value; };
  console.log = () => {};

  try {
    logger.error('HTTP request failed', {
      code: 'REQUEST_FAILED',
      statusCode: 500,
      tenantId: 'tenant-a',
      step: 2,
      operationId: 'operation-a',
      password: 'must-not-persist',
      apiKey: 'must-not-persist',
      rawInput: 'private request'
    });
  } finally {
    fs.appendFileSync = originalAppendFileSync;
    console.log = originalConsoleLog;
  }

  const entry = JSON.parse(persisted.trim());
  assert.equal(entry.message, 'HTTP request failed');
  assert.equal(entry.code, 'REQUEST_FAILED');
  assert.equal(entry.statusCode, 500);
  assert.equal(entry.tenantId, 'tenant-a');
  assert.equal(entry.step, 2);
  assert.equal(entry.operationId, 'operation-a');
  assert.equal(Object.hasOwn(entry, 'password'), false);
  assert.equal(Object.hasOwn(entry, 'apiKey'), false);
  assert.equal(Object.hasOwn(entry, 'rawInput'), false);
});

