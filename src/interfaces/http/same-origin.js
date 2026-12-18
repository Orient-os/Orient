'use strict';

function isSameOrigin(req) {
  const origin = req.headers.origin;
  const host = req.headers.host;
  if (typeof origin !== 'string' || typeof host !== 'string' ||
      !/^(?:[a-z0-9.-]+|\[[a-f0-9:.]+\])(?::\d+)?$/i.test(host)) return false;
  try {
    const scheme = req.socket?.encrypted ? 'https:' : 'http:';
    const expectedOrigin = new URL(scheme + '//' + host).origin;
    return origin === expectedOrigin;
  } catch {
    return false;
  }
}

module.exports = isSameOrigin;
