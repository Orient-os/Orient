'use strict';

const OPTION_KEYS = new Set(['getAccountMetrics', 'getActivityMetrics', 'now']);
const ACCOUNT_KEYS = ['registeredAccounts', 'newAccountsLast7Days', 'disabledAccounts'];
const ACTIVITY_KEYS = ['successfulLogins', 'failedLogins', 'serverErrors'];
const DAY_MS = 86_400_000;

function invalidSource(message) {
  return Object.assign(new Error(message), { code: 'OWNER_METRICS_SOURCE_INVALID' });
}

function readCounts(source, keys) {
  if (!source || typeof source !== 'object' ||
      Object.keys(source).length !== keys.length || keys.some(key => !Object.hasOwn(source, key))) {
    throw invalidSource('Invalid aggregate shape');
  }

  return Object.fromEntries(keys.map(key => {
    const value = source[key];
    if (!Number.isSafeInteger(value) || value < 0) throw invalidSource('Invalid metrics aggregate');
    return [key, value];
  }));
}

class OwnerMetricsService {
  #readAccounts;
  #readActivity;
  #now;

  constructor(options = {}) {
    const prototype = options && typeof options === 'object' ? Object.getPrototypeOf(options) : undefined;
    if ((prototype !== Object.prototype && prototype !== null) ||
        Reflect.ownKeys(options).some(key =>
          !OPTION_KEYS.has(key) || !Object.hasOwn(Object.getOwnPropertyDescriptor(options, key), 'value'))) {
      throw Object.assign(new TypeError('Unexpected owner metrics option'), {
        code: 'OWNER_METRICS_SOURCE_UNEXPECTED'
      });
    }

    const { getAccountMetrics, getActivityMetrics, now = Date.now } = options;
    if (typeof getAccountMetrics !== 'function' || typeof getActivityMetrics !== 'function') {
      throw Object.assign(new TypeError('Aggregate sources required'), { code: 'OWNER_METRICS_SOURCE_REQUIRED' });
    }
    if (typeof now !== 'function') throw new TypeError('now must be a function');
    this.#readAccounts = getAccountMetrics;
    this.#readActivity = getActivityMetrics;
    this.#now = now;
  }

  async getSnapshot() {
    const now = this.#now();
    if (!Number.isFinite(now)) {
      throw Object.assign(new Error('Invalid metrics clock'), { code: 'OWNER_METRICS_CLOCK_INVALID' });
    }
    const generatedAt = new Date(now).toISOString();
    const newAccountsSince = new Date(now - 7 * DAY_MS).toISOString();
    const activitySince = new Date(now - DAY_MS).toISOString();
    const [accounts, activity] = await Promise.all([
      this.#readAccounts({ now: generatedAt }),
      this.#readActivity({ since: activitySince, until: generatedAt })
    ]);
    const summary = { ...readCounts(accounts, ACCOUNT_KEYS), ...readCounts(activity, ACTIVITY_KEYS) };
    if (summary.newAccountsLast7Days > summary.registeredAccounts ||
        summary.disabledAccounts > summary.registeredAccounts) {
      throw invalidSource('Inconsistent account aggregate');
    }

    return {
      apiVersion: 1,
      generatedAt,
      windows: {
        accountState: { asOf: generatedAt },
        newAccounts: { since: newAccountsSince, until: generatedAt },
        authentication: { since: activitySince, until: generatedAt },
        serverErrors: { since: activitySince, until: generatedAt }
      },
      summary
    };
  }
}

module.exports = OwnerMetricsService;
