'use strict';

const {
  resolvePersistenceCapabilities,
  verifyPersistenceAdapter
} = require('../../src/core/persistence/contracts/persistence-capability-validator');

function verifiedJsonPersistenceCapabilities(persistence) {
  const resolved = resolvePersistenceCapabilities({
    adapter: 'json',
    profile: 'local',
    enabledCapabilities: ['approval.durable', 'execution.resumeLease']
  });
  return verifyPersistenceAdapter({
    adapter: 'json',
    persistence,
    resolved
  });
}

module.exports = verifiedJsonPersistenceCapabilities;
