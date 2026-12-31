'use strict';

const { LOOPBACK_HOSTS } = require('../../core/config/local-bind-policy');

function loopbackHostname(host) {
  if (typeof host !== 'string' ||
      !/^(?:[a-z0-9.-]+|\[[a-f0-9:.]+\])(?::\d+)?$/i.test(host)) return null;
  try {
    const hostname = new URL('http://' + host).hostname.toLowerCase();
    const normalized = hostname.startsWith('[') && hostname.endsWith(']')
      ? hostname.slice(1, -1)
      : hostname;
    return LOOPBACK_HOSTS.has(normalized) ? normalized : null;
  } catch {
    return null;
  }
}

function isSameOrigin(req) {
  const origin = req.headers.origin;
  const host = req.headers.host;
  if (typeof origin !== 'string' || loopbackHostname(host) === null) return false;
  try {
    const scheme = req.socket?.encrypted ? 'https:' : 'http:';
    const expectedOrigin = new URL(scheme + '//' + host).origin;
    return origin === expectedOrigin;
  } catch {
    return false;
  }
}

module.exports = isSameOrigin;
