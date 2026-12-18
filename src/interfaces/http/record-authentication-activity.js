'use strict';

const logger = require('../../core/logging/logger');

async function recordAuthenticationActivity(activityAudit, outcome) {
  try {
    if (typeof activityAudit?.recordAuthenticationOutcome === 'function') {
      await activityAudit.recordAuthenticationOutcome(outcome);
    }
  } catch {
    logger.error('Authentication activity write failed', { code: 'AUTHENTICATION_ACTIVITY_WRITE_FAILED' });
  }
}

module.exports = recordAuthenticationActivity;
