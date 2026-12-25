'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '../..');
const NATIVE = path.join(ROOT, 'src/infrastructure/model/local-isolation');
const POLICY = path.join(NATIVE, 'linux-seccomp.c');
const LAUNCHER = path.join(NATIVE, 'linux-launcher.c');
const HELPER = path.join(ROOT, 'test/helpers/local-isolation-worker.c');
const supported = process.platform === 'linux' && process.arch === 'x64';
const pinnedLauncher = require('../../src/infrastructure/model/local-isolation/launcher');

function run(executable, args, options = {}) {
  return spawnSync(executable, args, {
    encoding: 'utf8', timeout: 25_000, maxBuffer: 256 * 1024,
    env: { PATH: '/usr/bin:/bin', LANG: 'C' },
    ...options
  });
}
function build(t, source, definitions = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-01d1-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const out = path.join(dir, 'native-probe');
  const compile = run('cc', [
    '-std=gnu11', '-O2', '-Wall', '-Wextra', '-Werror', '-Wl,-z,now',
    '-pthread', '-I', NATIVE, ...definitions.map(name => '-D' + name),
    source, POLICY, '-o', out
  ]);
  assert.equal(compile.error, undefined, String(compile.error));
  assert.equal(compile.status, 0, compile.stdout + compile.stderr);
  return out;
}
// Independently specified native x86_64 classic-BPF instruction bytes.
// Each row is an 8-byte Linux sock_filter (code:u16, jt:u8, jf:u8, k:u32 LE).
// This is a reviewed textual policy expectation, not a digest generated from
// compiler output. Every production instruction and all jumps are checked.
const EXPECTED_PRODUCTION_POLICY = `
20 00 00 00 04 00 00 00
15 00 01 00 3e 00 00 c0
06 00 00 00 00 00 00 80
20 00 00 00 00 00 00 00
45 00 00 01 00 00 00 40
06 00 00 00 01 00 05 00
15 00 00 04 00 00 00 00
20 00 00 00 10 00 00 00
15 00 00 01 03 00 00 00
06 00 00 00 00 00 ff 7f
06 00 00 00 01 00 05 00
15 00 00 04 01 00 00 00
20 00 00 00 10 00 00 00
15 00 00 01 03 00 00 00
06 00 00 00 00 00 ff 7f
06 00 00 00 01 00 05 00
15 00 00 04 03 00 00 00
20 00 00 00 10 00 00 00
15 00 00 01 03 00 00 00
06 00 00 00 00 00 ff 7f
06 00 00 00 01 00 05 00
15 00 00 04 37 00 00 00
20 00 00 00 10 00 00 00
15 00 00 01 03 00 00 00
06 00 00 00 00 00 ff 7f
06 00 00 00 01 00 05 00
15 00 00 01 3c 00 00 00
06 00 00 00 00 00 ff 7f
15 00 00 01 e7 00 00 00
06 00 00 00 00 00 ff 7f
15 00 00 01 0f 00 00 00
06 00 00 00 00 00 ff 7f
15 00 00 05 9d 00 00 00
20 00 00 00 10 00 00 00
15 00 02 00 27 00 00 00
15 00 01 00 15 00 00 00
06 00 00 00 01 00 05 00
06 00 00 00 00 00 ff 7f
06 00 00 00 01 00 05 00
`;
const EXPECTED_FORK_ADDITION = `
15 00 00 01 39 00 00 00
06 00 00 00 00 00 ff 7f
15 00 00 01 3d 00 00 00
06 00 00 00 00 00 ff 7f
`;
function policyBytes(executable, testFork = false) {
  const prod = Buffer.from(EXPECTED_PRODUCTION_POLICY.replace(/\s/g, ''), 'hex');
  assert.equal(prod.length, 39 * 8);
  const addition = Buffer.from(EXPECTED_FORK_ADDITION.replace(/\s/g, ''), 'hex');
  const expected = testFork
    ? Buffer.concat([prod.subarray(0, 32 * 8), addition, prod.subarray(32 * 8)])
    : prod;
  const section = executable + '.policy';
  // objcopy's output file is distinct; do not rewrite the executable under test.
  const extracted = run('objcopy', [
    '--dump-section', '.orient_seccomp=' + section, executable, executable + '.copy'
  ]);
  assert.equal(extracted.error, undefined, String(extracted.error));
  assert.equal(extracted.status, 0, extracted.stdout + extracted.stderr);
  assert.deepEqual(fs.readFileSync(section), expected);
}

function invokeNative(executable) {
  return new Promise((resolve, reject) => {
    const proc = spawn(executable, [], {
      stdio: ['pipe', 'pipe', 'pipe'], detached: true,
      env: { PATH: '/usr/bin:/bin', LANG: 'C' }
    });
    let stdout = '', stderr = '', sent = 0, timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { process.kill(-proc.pid, 'SIGKILL'); } catch { /* process already dead */ }
    }, 8_000);
    proc.stdin.on('error', () => { /* process may fail before ready */ });
    proc.stdout.on('data', chunk => {
      stdout += chunk.toString('utf8');
      // The fixture sends exactly one fixed synthetic byte, never user text.
      if (stdout === 'READY\n' && sent === 0) {
        sent = 1;
        proc.stdin.end('Q');
      }
      if (stdout.length > 64) {
        try { process.kill(-proc.pid, 'SIGKILL'); } catch { /* dead */ }
      }
    });
    proc.stderr.on('data', chunk => {
      stderr += chunk.toString('utf8');
      if (stderr.length > 256) {
        try { process.kill(-proc.pid, 'SIGKILL'); } catch { /* dead */ }
      }
    });
    proc.once('error', error => { clearTimeout(timer); reject(error); });
    proc.once('close', (status, signal) => {
      clearTimeout(timer);
      resolve({ status, signal, stdout, stderr, sent, timedOut });
    });
  });
}

test('01D1 production wrapper fails closed without reviewed binary pin and rejects configuration overrides', () => {
  assert.deepEqual(pinnedLauncher.launchLocalIsolationProbe(), {
    status: 'UNAVAILABLE', code: 'LOCAL_ISOLATION_ARTIFACT_UNPINNED'
  });
  assert.deepEqual(pinnedLauncher.launchLocalIsolationProbe({ hash: 'a'.repeat(64), path: '/tmp/untrusted' }), {
    status: 'UNAVAILABLE', code: 'LOCAL_ISOLATION_REQUEST_INVALID'
  });
  // No execution route is linked to this wrapper until an approved artifact
  // pin and immutable execution binding exist. Neither response has text.
  assert.deepEqual(Object.keys(pinnedLauncher), ['launchLocalIsolationProbe']);
});

test('01D1 native production policy: 33 raw EPERM probes including fork, actual TSYNC and inherited IP closure', {
  skip: supported ? false : 'native Linux x86_64 kernel required; wrapper remains fail-closed'
}, t => {
  const binary = build(t, HELPER);
  policyBytes(binary);
  const actual = run(binary, []);
  assert.equal(actual.error, undefined, String(actual.error));
  assert.equal(actual.status, 0, actual.stdout + actual.stderr);
  assert.match(actual.stdout, /positive connected UDS roundtrip passed/);
  assert.match(actual.stdout, /production fork return=-1 errno=1/);
  assert.match(actual.stdout, /probes=33 baseline=1 TSYNC_peer=1 inherited_IP_closed=1 i386_SIGSYS=0/);
});

test('01D1 native independent fork-test variant: 34 raw EPERM probes, inherited filter and i386 SIGSYS', {
  skip: supported ? false : 'native Linux x86_64 kernel required; wrapper remains fail-closed'
}, t => {
  // This variant is never linked into the production launcher executable.
  const binary = build(t, HELPER, ['ORIENT_ISOLATION_TEST_FORK']);
  policyBytes(binary, true);
  const actual = run(binary, []);
  assert.equal(actual.error, undefined, String(actual.error));
  assert.equal(actual.status, 0, actual.stdout + actual.stderr);
  assert.match(actual.stdout, /positive connected UDS roundtrip passed/);
  assert.match(actual.stdout, /child socket return=-1 errno=1/);
  assert.match(actual.stdout, /child execve return=-1 errno=1/);
  assert.match(actual.stdout, /probes=34 baseline=1 TSYNC_peer=1 inherited_IP_closed=1 i386_SIGSYS=1/);
});

test('01D1 actual native bootstrap: verified UDS synthetic roundtrip, no production wrapper activation', {
  skip: supported ? false : 'native Linux x86_64 kernel required; wrapper remains fail-closed'
}, async t => {
  const binary = build(t, LAUNCHER);
  policyBytes(binary);
  const actual = await invokeNative(binary);
  assert.deepEqual(actual, {
    status: 0, signal: null, stdout: 'READY\nA\n', stderr: '', sent: 1, timedOut: false
  });
});

test('01D1 actual unfiltered socket denial assertion is RED before installation', {
  skip: supported ? false : 'native Linux x86_64 kernel required; wrapper remains fail-closed'
}, t => {
  const binary = build(t, HELPER, ['ORIENT_ISOLATION_TEST_RED_CONTROL']);
  policyBytes(binary);
  const actual = run(binary, []);
  assert.equal(actual.error, undefined, String(actual.error));
  // Exit 2 is ambient denial/inconclusive, never accepted as RED proof.
  assert.equal(actual.status, 1, actual.stdout + actual.stderr);
  assert.match(actual.stdout, /RED unfiltered socket return=[0-9]+ errno=0 denial_assertion=0/);
});

for (const [fault, expectedExit] of [
  ['WRONG_PEER', 11], ['WRONG_GENERATION', 12], ['EARLY_CRASH', 13],
  ['FILTER_FAILURE', 14], ['TIMEOUT', 15]
]) {
  test('01D1 native bootstrap fault ' + fault + ' produces no request or answer', {
    skip: supported ? false : 'native Linux x86_64 kernel required; wrapper remains fail-closed'
  }, async t => {
    // Compiler-only fault variants; production has no fault/input switches.
    const binary = build(t, LAUNCHER, ['ORIENT_ISOLATION_TEST_' + fault]);
    policyBytes(binary);
    const actual = await invokeNative(binary);
    assert.equal(actual.status, expectedExit, JSON.stringify(actual));
    assert.equal(actual.stdout, '');
    assert.equal(actual.sent, 0);
    assert.equal(actual.timedOut, false, 'native deadline should end process before fixture timeout');
  });
}
