const crypto = require('crypto');

const MAX_HASH_BYTES = 256 * 1024 * 1024;

class ProposalValidator {
  constructor({ workspace } = {}) {
    if (!workspace) {
      throw new TypeError('workspace is required');
    }

    this.workspace = workspace;
  }

  async validate({ proposals = [] } = {}) {
    if (!Array.isArray(proposals)) {
      throw new TypeError('proposals must be an array');
    }

    const paths = new Set();
    const errors = [];

    for (const [index, proposal] of proposals.entries()) {
      try {
        if (!proposal || typeof proposal !== 'object') {
          throw new TypeError('proposal must be an object');
        }

        const {
          action,
          path,
          content = ''
        } = proposal;

        if (action !== 'create' && action !== 'update') {
          throw new TypeError(
            'proposal action must be create or update'
          );
        }

        if (typeof path !== 'string' || !path) {
          throw new TypeError(
            'proposal path is required'
          );
        }

        if (typeof content !== 'string') {
          throw new TypeError(
            'proposal content must be a string'
          );
        }

        if (paths.has(path)) {
          throw new Error(
            `Duplicate proposal path: ${path}`
          );
        }

        paths.add(path);

        const exists =
          await this.workspace.exists(path);

        if (action === 'create' && exists) {
          throw new Error(
            `File already exists: ${path}`
          );
        }

        if (action === 'update' && !exists) {
          throw new Error(
            `File does not exist: ${path}`
          );
        }

        if (action === 'update') {
          const expectedContentSha256 = proposal.expectedContentSha256;
          if (typeof expectedContentSha256 !== 'string') {
            const error = new Error(`Update proposal requires a before-image SHA-256 digest: ${path}`);
            error.code = 'CHANGE_PRECONDITION_REQUIRED';
            throw error;
          }
          if (!/^[a-f0-9]{64}$/i.test(expectedContentSha256)) {
            const error = new Error(`Update proposal has an invalid before-image SHA-256 digest: ${path}`);
            error.code = 'CHANGE_PRECONDITION_INVALID';
            throw error;
          }

          const actualContentSha256 = typeof this.workspace.hashFile === 'function'
            ? await this.workspace.hashFile(path, { maxBytes: MAX_HASH_BYTES })
            : crypto.createHash('sha256').update(await this.workspace.readText(path, { maxBytes: MAX_HASH_BYTES })).digest('hex');
          if (actualContentSha256 !== expectedContentSha256.toLowerCase()) {
            const error = new Error(
              `Change precondition failed: ${path} was modified after the proposal was created`
            );
            error.code = 'CHANGE_PRECONDITION_FAILED';
            error.expectedContentSha256 = expectedContentSha256.toLowerCase();
            error.actualContentSha256 = actualContentSha256;
            throw error;
          }
        }
      } catch (error) {
        errors.push({
          index,
          name: error.name,
          code: error.code,
          message: error.message,
          expectedContentSha256: error.expectedContentSha256,
          actualContentSha256: error.actualContentSha256
        });
      }
    }

    return {
      valid: errors.length === 0,
      errors
    };
  }
}

module.exports = ProposalValidator;
