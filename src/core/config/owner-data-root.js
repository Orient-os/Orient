'use strict';

const path = require('node:path');

function resolveOwnerDataRoot({ repoRoot, configuredPath = process.env.ORIENT_DATA_DIR } = {}) {
  if (typeof repoRoot !== 'string' || !path.isAbsolute(repoRoot)) {
    throw Object.assign(new Error('Repository root must be an absolute path'), {
      code: 'BACKUP_DATA_ROOT_INVALID'
    });
  }
  if (configuredPath !== undefined && configuredPath !== '') {
    if (typeof configuredPath !== 'string' || !path.isAbsolute(configuredPath)) {
      throw Object.assign(new Error('ORIENT_DATA_DIR must be an absolute path'), {
        code: 'BACKUP_DATA_ROOT_RELATIVE'
      });
    }
    return path.normalize(configuredPath);
  }
  return path.join(repoRoot, '.orient-data');
}

module.exports = { resolveOwnerDataRoot };
