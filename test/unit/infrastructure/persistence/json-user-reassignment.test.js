const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { reassignJsonRecord } = require('../../../../src/infrastructure/persistence/json/json-user-reassignment');

test('reassigns exactly one unowned JSON record only with explicit confirmation and reason', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-json-reassign-'));
  const filePath = path.join(directory, 'executions.json');
  fs.writeFileSync(filePath, JSON.stringify([{ executionId: 'legacy-1', tenantId: 'tenant-a' }]));

  assert.throws(
    () => reassignJsonRecord({
      filePath, kind: 'executions', recordId: 'legacy-1',
      targetUserId: 'user-a', confirmation: 'wrong',
      reason: 'explicit operator decision'
    }),
    error => error.code === 'JSON_REASSIGN_CONFIRMATION_REQUIRED'
  );

  const reassigned = reassignJsonRecord({
    filePath, kind: 'executions', recordId: 'legacy-1',
    targetUserId: 'user-a',
    confirmation: 'REASSIGN:legacy-1:user-a',
    reason: 'explicit operator decision'
  });
  assert.equal(reassigned.userId, 'user-a');
  assert.equal(JSON.parse(fs.readFileSync(filePath, 'utf8'))[0].userId, 'user-a');
});
