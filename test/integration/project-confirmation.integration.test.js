'use strict';
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const createPersistence = require('../../src/infrastructure/persistence/persistence-factory');
const { cases } = require('../helpers/project-confirmation');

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
