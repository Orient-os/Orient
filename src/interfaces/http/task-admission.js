'use strict';
const { performance } = require('node:perf_hooks');
const { assertPersistencePrincipal } = require('../../core/security/persistence-principal');

function validTaskRead(req) {
  if (
    req.headers['transfer-encoding'] !== undefined ||
    ![undefined, '0'].includes(req.headers['content-length']) ||
    req.url.length > 512 ||
    !/^\/user\/chat\/tasks(?:\?[^#]+)?$/.test(req.url)
  )
    return false;
  const raw = req.url.split('?')[1];
  if (req.url.indexOf('?') !== req.url.lastIndexOf('?')) return false;
  if (!raw) return true;
  const seen = new Set();
  for (const field of raw.split('&')) {
    const match = /^(limit|offset|userId|role)=([A-Za-z0-9_-]{1,200})$/.exec(field);
    if (!match || seen.has(match[1])) return false;
    const [, key, value] = match;
    seen.add(key);
    // Legacy identity hints remain inert. Only the verified cookie is used.
    if (key === 'limit' && (!/^[1-9]\d{0,2}$/.test(value) || Number(value) > 100)) return false;
    if (key === 'offset' && (!/^(0|[1-9]\d{0,4})$/.test(value) || Number(value) > 10000)) return false;
  }
  return true;
}

// One gate per server. Only accepted timestamps are retained. Cleanup is
// lazy, bounded by 64 scopes and 120 admitted reads, with no timer per user.
function createTaskAdmission({ clock = () => performance.now() } = {}) {
  const scopes = new Map();
  const fresh = () => ({ active: 0, times: [] });
  const all = fresh();
  const windowMs = 10000;
  function take(principal) {
    const p = assertPersistencePrincipal(principal);
    if (p.role !== 'user') throw new Error('USER_AUTH_REQUIRED');
    const key = JSON.stringify([p.tenantId, p.userId]);
    const now = clock();
    const prune = (b) => {
      while (b.times.length && b.times[0] + windowMs <= now) b.times.shift();
    };
    prune(all);
    let earliest = Infinity;
    for (const [id, bucket] of scopes) {
      prune(bucket);
      if (!bucket.times.length && !bucket.active) scopes.delete(id);
      else earliest = Math.min(earliest, bucket.times.length ? bucket.times.at(-1) + windowMs : now + 1000);
    }
    const user = scopes.get(key) ?? fresh();
    let until = now;
    if (!scopes.has(key) && scopes.size >= 64) until = earliest;
    if (user.active >= 4 || all.active >= 24) until = Math.max(until, now + 1000);
    if (user.times.length >= 12) until = Math.max(until, user.times[0] + windowMs);
    if (all.times.length >= 120) until = Math.max(until, all.times[0] + windowMs);
    if (until > now) return { retryAfter: Math.ceil((until - now) / 1000) };
    scopes.set(key, user);
    user.times.push(now);
    all.times.push(now);
    user.active++;
    all.active++;
    let released = false;
    return {
      release() {
        if (released) return;
        released = true;
        user.active--;
        all.active--;
      }
    };
  }
  return { take, size: () => scopes.size };
}
module.exports = { validTaskRead, createTaskAdmission };
