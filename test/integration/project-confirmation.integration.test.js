'use strict';
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const createPersistence = require('../../src/infrastructure/persistence/persistence-factory');
const assert = require('node:assert/strict');
const Runtime = require('../../src/core/runtime/orient-runtime');
const { cases, options, scenario } = require('../helpers/project-confirmation');

for (const persistenceMode of ['json', 'sqlite']) {
  test(persistenceMode + ' project outcome confirmation', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-proof-'));
    const service = createPersistence({ persistenceMode, agentDataDirectory: path.join(root, 'data', 'agent') });
    try { await cases(t, service.adapter); }
    finally {
      await service.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

for (const persistenceMode of ['json', 'sqlite']) {
  test(persistenceMode + ' review is readable after closing the factory and reopening three times', async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-review-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const open = () => createPersistence({ persistenceMode, agentDataDirectory: path.join(root, 'agent') });
    const service = open();
    const reason = 'outcome_unknown';
    try {
      await scenario(service.adapter, 'reopen', { answer: null, reason });
    } finally {
      await service.close();
    }
    const id = 'confirm-reopen';
    let initial;
    for (let read = 0; read < 3; read++) {
      const fresh = open();
      try {
        const persistence = fresh.adapter;
        const status = await Runtime.prototype.getExecutionStatus.call(
          { persistence, tenantId: options.tenantId,
            projectReviewStore: require('../../src/infrastructure/persistence/project-review-v2') }, id, options);
        assert.equal(status.status, 'needs_review');
        assert.deepEqual(status.review, { reason, retryable: false });
        assert.equal(status.projectOutcome, undefined);
        const checkpoint = await persistence.checkpoints.findLatest(id, options);
        const [step] = checkpoint.snapshot.steps;
        const row = await persistence.idempotency.findByKey(step.operationId, options);
        assert.equal(row.status, 'running');
        assert.equal(row.id, step.projectReservationId);
        assert.equal(step.projectReview.reason, reason);
        initial ??= { row, checkpoint };
        assert.deepEqual({ row, checkpoint }, initial);
      } finally {
        await fresh.close();
      }
    }
  });
}
