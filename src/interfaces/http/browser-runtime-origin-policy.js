'use strict';

const net = require('node:net');

const FORWARDING_HEADERS = [
  'forwarded',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-forwarded-port',
  'x-original-host',
  'x-original-url',
  'x-rewrite-url'
];

const LOOPBACK_HOST_NAMES = ['127.0.0.1', 'localhost', '[::1]'];

function isExplicitBrowserOrigin(origin) {
  if (typeof origin !== 'string' || origin.includes('*')) return false;
  try {
    const parsed = new URL(origin);
    return parsed.protocol === 'https:' && parsed.origin === origin;
  } catch {
    return false;
  }
}

function parseBrowserRuntimeOrigin(value) {
  if (value === undefined || value === '') return null;
  const origin = typeof value === 'string' ? value.trim() : value;
  if (typeof origin === 'string' && /github\.io|is-a\.dev/i.test(origin)) {
    throw new TypeError('ORIENT_BROWSER_RUNTIME_ORIGIN: github.io and is-a.dev are shared domains. Set the project’s own registered HTTPS domain.');
  }
  if (!isExplicitBrowserOrigin(origin)) {
    throw new TypeError('ORIENT_BROWSER_RUNTIME_ORIGIN must be one explicit HTTPS origin');
  }
  const hostname = new URL(origin).hostname;
  if (hostname === 'localhost' || hostname.endsWith('.localhost') ||
      net.isIP(hostname.replace(/^\[|\]$/g, '')) || !hostname.includes('.')) {
    throw new TypeError('Browser Runtime pairing requires a dedicated HTTPS domain');
  }
  return origin;
}

function isLoopbackAuthority(authority, port) {
  if (typeof authority !== 'string' || !Number.isInteger(port) || port < 1 || port > 65535) {
    return false;
  }
  const host = authority.toLowerCase();
  return LOOPBACK_HOST_NAMES.some(name => host === name + ':' + port || (port === 80 && host === name));
}

function isLoopbackAddress(address) {
  if (typeof address !== 'string' || !address) return false;
  let candidate = address.toLowerCase();
  if (candidate.startsWith('[') && candidate.endsWith(']')) {
    candidate = candidate.slice(1, -1);
  }
  if (candidate.startsWith('::ffff:')) {
    const mapped = candidate.slice('::ffff:'.length);
    if (net.isIP(mapped) === 4) candidate = mapped;
    else {
      const hex = mapped.split(':');
      if (hex.length === 2 && hex.every(part => /^[0-9a-f]{1,4}$/.test(part))) {
        const high = Number.parseInt(hex[0], 16);
        const low = Number.parseInt(hex[1], 16);
        candidate = [
          String((high >> 8) & 255),
          String(high & 255),
          String((low >> 8) & 255),
          String(low & 255)
        ].join('.');
      }
    }
  }
  const family = net.isIP(candidate);
  if (family === 4) return Number(candidate.split('.')[0]) === 127;
  return family === 6 && candidate === '::1';
}

function validateBrowserRuntimeRequest(req, { allowedOrigin = null, allowDisabledStatus = false, port } = {}) {
  const headers = req?.headers || {};
  if (FORWARDING_HEADERS.some(name => headers[name] !== undefined)) {
    return { ok: false, code: 'BROWSER_FORWARDING_HEADER_REJECTED' };
  }

  if (!isLoopbackAddress(req?.socket?.remoteAddress)) {
    return { ok: false, code: 'BROWSER_PEER_REJECTED' };
  }

  if (!isLoopbackAuthority(headers.host, port)) {
    return { ok: false, code: 'BROWSER_HOST_REJECTED' };
  }

  const origin = headers.origin;
  if (!allowedOrigin && allowDisabledStatus) {
    try {
      // Nothing about the Runtime is exposed beyond a fixed disabled error.
      if (parseBrowserRuntimeOrigin(origin) === origin && origin) return { ok: true, origin };
    } catch {
      return { ok: false, code: 'BROWSER_ORIGIN_REJECTED' };
    }
  }
  if (!isExplicitBrowserOrigin(origin) || origin !== allowedOrigin) {
    return { ok: false, code: 'BROWSER_ORIGIN_REJECTED' };
  }

  return { ok: true, origin };
}

function validateLocalRuntimeRequest(req, { requireOrigin = false } = {}) {
  const headers = req?.headers || {};
  if (FORWARDING_HEADERS.some(name => headers[name] !== undefined)) {
    return { ok: false, code: 'BROWSER_FORWARDING_HEADER_REJECTED' };
  }
  if (!isLoopbackAddress(req?.socket?.remoteAddress)) {
    return { ok: false, code: 'BROWSER_PEER_REJECTED' };
  }
  if (!isLoopbackAuthority(headers.host, req?.socket?.localPort)) {
    return { ok: false, code: 'BROWSER_HOST_REJECTED' };
  }
  if ((requireOrigin || headers.origin !== undefined) && headers.origin !== new URL('http://' + headers.host).origin) {
    return { ok: false, code: 'BROWSER_ORIGIN_REJECTED' };
  }
  return { ok: true };
}

module.exports = {
  isExplicitBrowserOrigin,
  parseBrowserRuntimeOrigin,
  isLoopbackAddress,
  validateBrowserRuntimeRequest,
  validateLocalRuntimeRequest
};
