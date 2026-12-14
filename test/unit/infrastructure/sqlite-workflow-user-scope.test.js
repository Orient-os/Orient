'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const SqlitePersistence = require('../../../src/infrastructure/persistence/sqlite/sqlite-persistence');


test('SQLite workflow save rejects a userId-scoped update to a foreign workflow', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-sqlite-workflow-user-scope-'));
  const persistence = new SqlitePersistence({ filePath: path.join(directory, 'orient.db') });
  try {
    persistence.workflows.save({
      workflowId: 'workflow-user-b', tenantId: 'tenant-a', userId: 'user-b',
      state: 'WAITING', metadata: { userId: 'user-b', approvalBlocked: true }
    }, 'tenant-a');
    assert.throws(
      () => persistence.workflows.save({
        workflowId: 'workflow-user-b', tenantId: 'tenant-a', userId: 'user-b',
        state: 'COMPLETED', metadata: { userId: 'user-b', approvalBlocked: false }
      }, 'tenant-a', { userId: 'user-a' }),
      error => error.code === 'WORKFLOW_USER_ID_MISMATCH'
    );
    assert.equal(persistence.workflows.findById('workflow-user-b', 'tenant-a').state, 'WAITING');
  } finally {
    persistence.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
