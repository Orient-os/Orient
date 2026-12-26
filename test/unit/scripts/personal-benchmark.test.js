'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const file = path.resolve(__dirname, '../../../scripts/personal-benchmark.cjs');
const invoke = (...args) =>
  spawnSync(process.execPath, [file, ...args], {
    encoding: 'utf8',
    input: '',
    timeout: 30000
  });

test('benchmark refuses unbounded or unknown workload flags', () => {
  const run = invoke('--requests=9999999');
  assert.equal(run.status, 1);
  assert.match(run.stderr, /Usage:/);
  assert.equal(run.stdout, '');
});

test(
  'normal local probe reports a version, comparable scenarios and a confirmed clean shutdown',
  {
    skip: process.platform !== 'linux',
    timeout: 45000
  },
  () => {
    const run = invoke();
    assert.equal(run.status, 0, run.stderr);
    const reports = JSON.parse(run.stdout);
    assert.deepEqual(
      reports.map((row) => row.engine),
      ['json', 'sqlite']
    );
    assert.doesNotMatch(run.stdout, /sessionTag|Cookie|csrfToken|password|Bearer|\/tmp\/|@/i);
    for (const row of reports) {
      assert.equal(row.schemaVersion, 2);
      assert.equal(row.profile, 'quick');
      assert.equal(row.concurrentRuntimes, 1);
      assert.equal(row.cleanShutdown, true);
      assert.equal(row.dbPool, null);
      assert.deepEqual(
        row.results.map((s) => s.label),
        ['workspace_list', 'draft', 'foreign_file_read_denied', 'task_spike', 'revision_contention']
      );
      for (const s of row.results) {
        assert.ok(s.durationMs > 0 && s.p50ms <= s.p95ms && s.p95ms <= s.p99ms);
        assert.equal(s.errors, 0);
      }
      const spike = row.results[3];
      assert.equal(spike.requests, 50);
      assert.equal(spike.concurrency, 10);
      // Two users can start at most 24 reads. Concurrent limits can reject more.
      assert.ok(Number.isInteger(spike.rateLimited));
      assert.ok(spike.rateLimited >= 26 && spike.rateLimited < spike.requests);
      const race = row.results.at(-1);
      assert.equal(race.requests, 16);
      assert.equal(race.conflicts, 14);
    }
  }
);

test('comparison input is bounded and rejected before running a probe', () => {
  for (const input of ['[invalid private-input', ' '.repeat(65537)]) {
    const run = spawnSync(process.execPath, [file, '--compare'], { input, encoding: 'utf8', timeout: 5000 });
    assert.equal(run.status, 1);
    assert.equal(run.stdout, '');
    assert.match(run.stderr, /Invalid benchmark baseline/);
    assert.doesNotMatch(run.stderr, /private-input/);
  }
});

test('measurement deltas are signed and incompatible baselines cannot be presented as comparable', () => {
  const compare = require('../../../scripts/lib/compare-personal-benchmark');
  const scenario = {
    label: 'draft',
    requests: 8,
    concurrency: 2,
    pauseMs: 0,
    errors: 0,
    full: 0,
    conflicts: 0,
    rateLimited: 0,
    durationMs: 24,
    p50ms: 2,
    p95ms: 5,
    p99ms: 6,
    throughputPerSec: 330,
    cpuMs: 20,
    peakRSSMiB: 111
  };
  const previous = [
    {
      schemaVersion: 2,
      profile: 'quick',
      engine: 'sqlite',
      tenantIndex: 1,
      tenantCount: 1,
      concurrentRuntimes: 1,
      users: 2,
      cleanShutdown: true,
      node: 'v24',
      os: 'linux',
      arch: 'x64',
      cpus: 4,
      sqlite: '3',
      results: [scenario]
    }
  ];
  const updated = structuredClone(previous);
  updated[0].results[0].p95ms = 5.5;
  updated[0].results[0].throughputPerSec = 300;
  const delta = compare(previous, updated);
  assert.equal(delta[0][0].p95ms, 0.5);
  assert.equal(delta[0][0].throughputPerSec, -30);
  for (const change of [
    (x) => {
      x[0].engine = 'json';
    },
    (x) => {
      x[0].profile = 'extended';
    },
    (x) => {
      x[0].cpus = 8;
    },
    (x) => {
      x[0].cleanShutdown = false;
    },
    (x) => {
      x[0].results[0].concurrency = 3;
    },
    (x) => {
      x[0].results[0].errors = 1;
    },
    (x) => {
      x[0].results[0].p95ms = null;
    },
    (x) => x[0].results.pop(),
    (x) => x.pop()
  ]) {
    const changed = structuredClone(previous);
    change(changed);
    assert.throws(() => compare(changed, updated), /Incompatible benchmark/);
  }
});
