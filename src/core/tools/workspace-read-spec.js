'use strict';

const { defineToolSpec } = require('./tool-spec');

// Pure definition extracted from the reviewed workspace.read pilot.
// The trusted workspace binding is a request-time resource, not contract data.
// No production registry, ledger, or execution path imports this definition.
module.exports = defineToolSpec({
  name: 'workspace.read',
  version: '1',
  effects: 'read_only',
  idempotency: 'idempotent',
  capabilities: ['workspace.read'],
  risk: 'low',
  input: {
    type: 'object', additionalProperties: false, required: ['path'],
    properties: { path: { type: 'string', minLength: 1, maxLength: 512 } }
  },
  output: {
    type: 'object', additionalProperties: false,
    required: ['path', 'bytes', 'contentSha256', 'content', 'truncated'],
    properties: {
      path: { type: 'string', minLength: 1, maxLength: 512 },
      bytes: { type: 'integer', minimum: 0, maximum: 256 * 1024 },
      contentSha256: { type: 'string', minLength: 64, maxLength: 64, format: 'sha256-hex' },
      content: { type: 'string', maxLength: 30000 },
      truncated: { type: 'boolean' }
    }
  },
  limits: { maxInputBytes: 1024, maxOutputBytes: 131072, maxDepth: 8, maxItems: 200, timeoutMs: 10000 },
  scope: { resource: 'workspace', access: 'read' },
  cancellation: { beforeExecute: true, midExecute: false },
  audit: { matchMetadata: 'optional' },
  verification: { kind: 'none' }
});
