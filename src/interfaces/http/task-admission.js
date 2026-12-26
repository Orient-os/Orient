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

// Preserve one opening for the first unserved account. A competing read
// may use spare capacity, or wait for the earlier of a second opening and
// expiry of the reservation. A reservation never bypasses the hard cap.
function sharedDelay(count, cap, first, second, reservedMs) {
  const hardDelay = count >= cap ? first : 0;
  if (!reservedMs || count < cap - 1) return hardDelay;
  const spareDelay = count >= cap ? second : first;
  return Math.max(hardDelay, Math.min(reservedMs, spareDelay));
}

// One gate per server. At most 64 scopes, 120 accepted timestamps and
// one expiring retry key. No request queue, per-session state or timers.
function createTaskAdmission({ clock = () => performance.now() } = {}) {
  const scopes = new Map();
  const fresh = () => ({ active: 0, times: [] });
  const all = fresh();
  const windowMs = 10000;
  let priority = null;
  function take(principal) {
    const p = assertPersistencePrincipal(principal);
    if (p.role !== 'user') throw new Error('USER_AUTH_REQUIRED');
    const key = JSON.stringify([p.tenantId, p.userId]);
    const now = clock();
    if (priority && now >= priority.expires) priority = null;
    const reservedMs = priority && priority.key !== key ? priority.expires - now : 0;
    const prune = (b) => {
      while (b.times.length && b.times[0] + windowMs <= now) b.times.shift();
    };
    prune(all);
    let first = Infinity,
      second = Infinity;
    for (const [id, bucket] of scopes) {
      prune(bucket);
      if (!bucket.times.length && !bucket.active) {
        scopes.delete(id);
        continue;
      }
      const delay = bucket.times.length ? bucket.times.at(-1) + windowMs - now : 1000;
      second = Math.min(second, Math.max(first, delay));
      first = Math.min(first, delay);
    }
    const user = scopes.get(key) ?? fresh();
    const unserved = !scopes.has(key);
    // The end of a running read is unknown. Poll at one second, respecting
    // any longer known delay from a rolling window or the account registry.
    const delay = Math.max(
      unserved ? sharedDelay(scopes.size, 64, first, second, reservedMs) : 0,
      user.active >= 4 ? 1000 : 0,
      user.times.length >= 12 ? user.times[0] + windowMs - now : 0,
      sharedDelay(all.active, 24, 1000, 1000, reservedMs),
      sharedDelay(
        all.times.length,
        120,
        all.times[0] + windowMs - now,
        all.times[1] + windowMs - now,
        reservedMs
      )
    );
    if (delay > 0) {
      const retryAfter = Math.ceil(delay / 1000);
      if (unserved && !priority) priority = { key, expires: now + (retryAfter + 1) * 1000 };
      return { retryAfter };
    }
    if (priority?.key === key) priority = null;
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
