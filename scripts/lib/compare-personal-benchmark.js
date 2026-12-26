'use strict';

// Compare only the same workload in a matching environment. App versions
// may differ. Never copy values or arbitrary keys from the input into output.
const environment = [
  'schemaVersion',
  'profile',
  'engine',
  'tenantIndex',
  'tenantCount',
  'concurrentRuntimes',
  'users',
  'node',
  'os',
  'arch',
  'cpus',
  'sqlite'
];
const workload = ['label', 'requests', 'concurrency', 'pauseMs'];
const metrics = [
  'durationMs',
  'p50ms',
  'p95ms',
  'p99ms',
  'throughputPerSec',
  'cpuMs',
  'peakRSSMiB',
  'rateLimited',
  'conflicts',
  'full'
];

function check(condition) {
  if (!condition) throw new Error('Incompatible benchmark baseline');
}

function compare(before, after) {
  check(Array.isArray(before) && Array.isArray(after) && before.length === after.length && after.length > 0);
  return after.map((current, i) => {
    const previous = before[i];
    check(current?.schemaVersion === 2 && current.cleanShutdown === true && previous?.cleanShutdown === true);
    check(environment.every((key) => Object.hasOwn(current, key) && current[key] === previous[key]));
    check(Array.isArray(previous.results) && previous.results.length === current.results.length);
    return current.results.map((row, j) => {
      const prior = previous.results[j];
      check(prior?.errors === 0 && row.errors === 0 && workload.every((key) => prior[key] === row[key]));
      const changes = { label: row.label };
      for (const key of metrics) {
        check(Number.isFinite(prior[key]) && prior[key] >= 0 && Number.isFinite(row[key]) && row[key] >= 0);
        changes[key] = Number((row[key] - prior[key]).toFixed(2));
      }
      return changes;
    });
  });
}
module.exports = compare;
