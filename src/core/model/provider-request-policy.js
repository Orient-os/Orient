'use strict';

const ProviderCatalog = require('./provider-catalog');

const MAX_REQUEST_BYTES = 64 * 1024;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30000;
const MAX_STREAM_CHARS = 12000;
const ALLOWED_ROLES = new Set(['system', 'user', 'assistant']);

function failure(code) {
  return Object.assign(new Error(code), { code });
}

function isSafeModel(value) {
  return typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 128 &&
    value.trim() === value &&
    !/[\u0000-\u001f\u007f]/.test(value);
}

function prepareRequest(provider, request = {}) {
  const catalogEntry = ProviderCatalog.get(provider?.id);
  if (!catalogEntry || provider.endpoint !== catalogEntry.endpoint) {
    throw failure('MODEL_PROVIDER_REQUEST_INVALID');
  }

  let endpoint;
  try {
    endpoint = new URL(provider.endpoint);
  } catch {
    throw failure('MODEL_PROVIDER_REQUEST_INVALID');
  }

  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password ||
      endpoint.search || endpoint.hash || endpoint.origin === 'null') {
    throw failure('MODEL_PROVIDER_REQUEST_INVALID');
  }

  const model = request.model === undefined ? catalogEntry.defaultModel : request.model;
  if (!isSafeModel(model)) throw failure('MODEL_PROVIDER_MODEL_INVALID');

  if (!Array.isArray(request.messages) || request.messages.length < 1 || request.messages.length > 64) {
    throw failure('MODEL_PROVIDER_REQUEST_INVALID');
  }

  const messages = [];
  for (const message of request.messages) {
    if (!message || typeof message !== 'object' || Array.isArray(message) ||
        !ALLOWED_ROLES.has(message.role) || typeof message.content !== 'string' ||
        /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(message.content)) {
      throw failure('MODEL_PROVIDER_REQUEST_INVALID');
    }
    messages.push({ role: message.role, content: message.content });
  }

  const body = { model, messages };
  const serialized = JSON.stringify(body);
  if (Buffer.byteLength(serialized, 'utf8') > MAX_REQUEST_BYTES) {
    throw failure('MODEL_PROVIDER_REQUEST_TOO_LARGE');
  }

  return Object.freeze({
    url: endpoint.toString().replace(/\/$/, '') + '/chat/completions',
    body,
    serialized
  });
}

module.exports = Object.freeze({
  MAX_REQUEST_BYTES,
  MAX_RESPONSE_BYTES,
  MAX_STREAM_CHARS,
  DEFAULT_TIMEOUT_MS,
  isSafeModel,
  prepareRequest
});
