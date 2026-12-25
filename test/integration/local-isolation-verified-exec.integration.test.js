'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '../..');
const SOURCE = path.join(ROOT, 'src/infrastructure/model/local-isolation/linux-verified-exec.c');
const VENDOR = path.join(ROOT, 'src/infrastructure/model/local-isolation/vendor');
const supported = process.platform === 'linux' && process.arch === 'x64';
const native = { skip: supported ? false : 'native Linux x86_64 required; product integration disabled' };
const env = { PATH: '/usr/bin:/bin', LC_ALL: 'C', TZ: 'UTC', HOME: '/tmp' };
const fixtureSource = `
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
extern char **environ;
int main(int argc, char **argv) {
    if (argc != 1 || strcmp(argv[0], "orient-local-isolation-launcher")) return 2;
    /* The standalone verifier must not leak its preparation alarm or mask. */
    sigset_t mask;
    if (alarm(0) != 0 || sigprocmask(SIG_SETMASK, NULL, &mask) != 0 || sigismember(&mask, SIGALRM) != 0) return 10;
    if (getuid() == 0 || getuid() != geteuid()) return 3;
    const char *path = getenv("PATH"), *locale = getenv("LC_ALL"), *lang = getenv("LANG"), *tz = getenv("TZ");
    if (!path || strcmp(path,"/usr/bin:/bin") || !locale || strcmp(locale,"C") ||
        !lang || strcmp(lang,"C") || !tz || strcmp(tz,"UTC") || getenv("ORIENT_TEST_CANDIDATE_PATH")) return 4;
    int count=0; while(environ[count]) ++count;
    if(count!=4) return 5;
    for(int fd=3; fd<32; ++fd) { errno=0; if(fcntl(fd,F_GETFD)!=-1 || errno!=EBADF) return 6; }
    if(write(1,"READY\\n",6)!=6) return 7;
    char q; if(read(0,&q,1)!=1 || q!='Q') return 8;
    return write(1,"A\\n",2)==2 ? 0 : 9;
}
`;

function run(command, args, options = {}) {
  return spawnSync(command, args, {
    encoding: 'utf8', timeout: 15_000, maxBuffer: 128 * 1024, env, ...options
  });
}
function compile(args) {
  const actual = run('cc', ['-std=gnu11', '-O2', '-D_FORTIFY_SOURCE=3', '-Wall', '-Wextra', '-Werror', '-static-pie', '-fPIE', '-Wl,--build-id=none,-z,relro,-z,now,-z,noexecstack', ...args]);
  assert.equal(actual.error, undefined, String(actual.error));
  assert.equal(actual.status, 0, actual.stdout + actual.stderr);
}
function verifyStaticPie(binary) {
  const outputs = ['-Wh', '-Wl', '-Wd'].map(flag => {
    const result = run('readelf', [flag, binary]);
    assert.equal(result.error, undefined, String(result.error));
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  });
  assert.match(outputs[0], /Class:\s+ELF64/);
  assert.match(outputs[0], /Type:\s+DYN/);
  assert.match(outputs[0], /Machine:\s+.*X86-64/);
  assert.doesNotMatch(outputs[1], /\bINTERP\b/);
  assert.doesNotMatch(outputs[2], /\(NEEDED\)/);
}
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-verified-exec-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const c = path.join(dir, 'fixture.c');
  const candidate = path.join(dir, 'candidate');
  fs.writeFileSync(c, fixtureSource);
  compile([c, '-o', candidate]);
  verifyStaticPie(candidate);
  // Deliberate non-executed trailing bytes provide a same-size tamper whose
  // ELF code remains runnable. The pin includes those bytes.
  fs.appendFileSync(candidate, Buffer.from('ORIENT-SYNTHETIC-TAIL'));
  const bytes = fs.readFileSync(candidate);
  assert.ok(bytes.length > 2 * 16384);
  const digest = crypto.createHash('sha256').update(bytes).digest('hex');
  return { dir, candidate, bytes, digest };
}
function verifier(f, mode = '', name = 'verify') {
  const binary = path.join(f.dir, name);
  const args = [
    '-DORIENT_VERIFIED_EXEC_TEST',
    '-DORIENT_TEST_CANDIDATE_PATH=' + JSON.stringify(f.candidate),
    '-DORIENT_TEST_PIN_SIZE=' + f.bytes.length + 'U',
    '-DORIENT_TEST_PIN_SHA256=' + JSON.stringify(f.digest)
  ];
  if (mode) args.push('-DORIENT_TEST_' + mode);
  compile([...args, SOURCE, '-o', binary]);
  verifyStaticPie(binary);
  return binary;
}
function launch(binary, { mutate, args = [], direct = false, runtimeEnv = {} } = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn(binary, args, {
      detached: true,
      ...(direct ? { argv0: 'orient-local-isolation-launcher' } : {}),
      stdio: direct ? ['pipe', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe', 'pipe', 'pipe'],
      // Native verifier must discard the extra environment. Direct test
      // explicitly supplies only the fixture's canonical environment.
      env: direct ? { PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C', TZ: 'UTC' } :
        { ...env, ORIENT_TEST_CANDIDATE_PATH: '/untrusted-runtime-override', ...runtimeEnv }
    });
    let stdout = '', stderr = '', sent = 0, paused = false, timeout = false;
    function kill() {
      try { process.kill(-proc.pid, 'SIGKILL'); } catch { /* already exited */ }
    }
    const timer = setTimeout(() => { timeout = true; kill(); }, 5_000);
    proc.stdin.on('error', () => {});
    if (!direct) {
      proc.stdio[3].on('error', () => {});
      proc.stdio[4].on('error', () => {});
    }
    proc.stdout.on('data', chunk => {
      stdout += chunk.toString('utf8');
      if (stdout === 'READY\n' && sent === 0) {
        sent = 1;
        proc.stdin.end('Q');
      }
      if (stdout.length > 4096) kill();
    });
    proc.stderr.on('data', chunk => {
      stderr += chunk.toString('utf8');
      if (mutate && !paused && stderr.includes('copy-paused\n')) {
        paused = true;
        try {
          mutate();
          proc.stdio[3].end('G');
        } catch (error) {
          clearTimeout(timer);
          kill();
          reject(error);
        }
      }
      if (stderr.length > 4096) kill();
    });
    proc.once('error', error => { clearTimeout(timer); reject(error); });
    proc.once('close', (status, signal) => {
      clearTimeout(timer);
      resolve({ status, signal, stdout, stderr, sent, paused, timeout });
    });
  });
}
function negative(actual, receipts = []) {
  assert.equal(actual.timeout, false, JSON.stringify(actual));
  assert.equal(actual.signal, null, JSON.stringify(actual));
  assert.ok(Number.isInteger(actual.status) && actual.status > 0, JSON.stringify(actual));
  assert.equal(actual.stdout, '', JSON.stringify(actual));
  assert.equal(actual.sent, 0, JSON.stringify(actual));
  let previous = -1;
  for (const receipt of receipts) {
    const at = actual.stderr.indexOf(receipt + '\n');
    assert.ok(at > previous, receipt + ' missing/out of order: ' + JSON.stringify(actual));
    previous = at;
  }
}
function positive(actual, receipts) {
  assert.equal(actual.timeout, false, JSON.stringify(actual));
  assert.equal(actual.signal, null, JSON.stringify(actual));
  assert.equal(actual.status, 0, JSON.stringify(actual));
  assert.equal(actual.stdout, 'READY\nA\n', JSON.stringify(actual));
  assert.equal(actual.sent, 1, JSON.stringify(actual));
  assert.doesNotMatch(actual.stderr, /exec-returned-no-candidate/);
  let previous = -1;
  for (const receipt of receipts) {
    const at = actual.stderr.indexOf(receipt + '\n');
    assert.ok(at > previous, receipt + ' missing/out of order: ' + JSON.stringify(actual));
    previous = at;
  }
}
const successful = ['copy-exact-eof', 'seals-exact', 'hash-match', 'exec-attempt-same-sealed-fd'];

const katSource = `
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>
#include "rfc6234-sha256.h"
int main(int argc, char **argv) {
    if (argc != 2) return 1;
    char *end; unsigned long chunk = strtoul(argv[1], &end, 10);
    if (*end || chunk == 0 || chunk > 16384) return 1;
    SHA256Context ctx;
    unsigned char buf[16384], digest[SHA256HashSize];
    if (SHA256Reset(&ctx) != shaSuccess) return 1;
    for (;;) {
      ssize_t n = read(0,buf,sizeof(buf));
      if(n<0 && errno==EINTR) continue;
      if(n<0) return 1;
      if(n==0) break;
      for(size_t at=0; at<(size_t)n;) {
        size_t count=(size_t)n-at;
        if(count>chunk) count=chunk;
        if(SHA256Input(&ctx,buf+at,(unsigned int)count)!=shaSuccess) return 1;
        at+=count;
      }
    }
    if(SHA256Result(&ctx,digest)!=shaSuccess) return 1;
    for(size_t i=0;i<sizeof(digest);++i) printf("%02x",digest[i]);
    puts("");
    return 0;
}
`;
function hashHarness(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-rfc6234-kat-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const c = path.join(dir, 'kat.c'), binary = path.join(dir, 'kat');
  fs.writeFileSync(c, katSource);
  compile(['-I', VENDOR, c, '-o', binary]);
  verifyStaticPie(binary);
  return binary;
}
function checkedHash(binary, chunk, bytes) {
  const actual = run(binary, [String(chunk)], { input: bytes });
  assert.equal(actual.error, undefined, String(actual.error));
  assert.equal(actual.status, 0, actual.stderr);
  assert.match(actual.stdout, /^[0-9a-f]{64}\n$/);
  return actual.stdout.trim();
}
test('01D2B1 exact vendored RFC6234 SHA256 NIST known-answer vectors and streaming', native, t => {
  const vendored = fs.readFileSync(path.join(VENDOR, 'rfc6234-sha256.h'));
  assert.equal(vendored.length, 27892);
  assert.equal(crypto.createHash('sha256').update(vendored).digest('hex'),
    '294f3701abc35c7ffd1a73e1c56ab1a28c0efc000b04defcf716d43b6cdc82dd');
  const binary = hashHarness(t);
  const vectors = [
    [Buffer.alloc(0), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'],
    [Buffer.from('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'],
    [Buffer.from('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq'), '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1'],
    [Buffer.alloc(1_000_000, 0x61), 'cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0']
  ];
  for (const [bytes, expected] of vectors) {
    for (const chunk of [1, 7, 63, 64, 65, 16384]) {
      assert.equal(checkedHash(binary, chunk, bytes), expected, 'NIST bytes=' + bytes.length + ' chunk=' + chunk);
    }
  }
});
test('01D2B1 vendored SHA256 differential against system sha256sum, deterministic 0–10 MiB and block boundaries', native, t => {
  const binary = hashHarness(t);
  const sizes = [
    0, 1, 2, 54, 55, 56, 57, 63, 64, 65, 127, 128, 129,
    1023, 1024, 1025, 16383, 16384, 16385, 65535, 65536, 65537,
    1_048_576, 10 * 1024 * 1024
  ];
  for (const size of sizes) {
    const bytes = Buffer.alloc(size);
    for (let i = 0; i < size; i++) bytes[i] = ((i * 131 + (i >>> 3) + 0xa5) ^ (i >>> 11)) & 0xff;
    const reference = run('sha256sum', [], { input: bytes });
    assert.equal(reference.error, undefined, String(reference.error));
    assert.equal(reference.status, 0, reference.stderr);
    assert.match(reference.stdout, /^[0-9a-f]{64}  -\n$/);
    const expected = reference.stdout.slice(0, 64);
    for (const chunk of [1, 55, 64, 16384]) {
      assert.equal(checkedHash(binary, chunk, bytes), expected, 'differential bytes=' + size + ' chunk=' + chunk);
    }
  }
});

test('01D2B1 product compile has no runtime fixture seams and production argv override is rejected', native, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-verifier-product-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const binary = path.join(dir, 'product');
  compile([SOURCE, '-o', binary]);
  verifyStaticPie(binary);
  const symbols = run('nm', ['--defined-only', binary]);
  assert.equal(symbols.status, 0, symbols.stderr);
  assert.doesNotMatch(symbols.stdout, /\b(?:socket|__socket|bind|__bind|accept4|__accept4)$/m);
  assert.doesNotMatch(symbols.stdout, /deny_af_alg|deny_one_syscall/);
  const bad = run('cc', ['-std=gnu11', '-DORIENT_TEST_CANDIDATE_PATH="/tmp/candidate"', SOURCE, '-o', path.join(dir, 'invalid')]);
  assert.equal(bad.error, undefined, String(bad.error));
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /Fixture seams require ORIENT_VERIFIED_EXEC_TEST/);
  const actual = await launch(binary, { args: ['/tmp/candidate'] });
  negative(actual);
  assert.equal(actual.stderr, '');
});

test('01D2B1 real kernel sealed memfd/userspace SHA256/same-FD exec positive synthetic Q/A and fixed env/FD contract', native, async t => {
  const f = fixture(t);
  positive(await launch(verifier(f)), successful);
});

for (const [name, delta] of [['short', -1], ['long', 1]]) {
  test('01D2B1 exact initial size rejects ' + name + ' before copy/hash', native, async t => {
    const f = fixture(t);
    const binary = verifier(f);
    fs.truncateSync(f.candidate, f.bytes.length + delta);
    const actual = await launch(binary);
    negative(actual, ['candidate-rejected']);
    assert.doesNotMatch(actual.stderr, /copy-exact-eof|seals-exact|hash-match|exec-attempt/);
  });
}

test('01D2B1 RED control: same-size tampered inert fixture runs directly but sealed verifier rejects hash', native, async t => {
  const f = fixture(t);
  const binary = verifier(f);
  const changed = Buffer.from(f.bytes);
  changed[changed.length - 1] ^= 1;
  fs.writeFileSync(f.candidate, changed);
  // Control: direct unverified ELF remains runnable; demonstrates significance
  // of rejecting tampered trailing bytes, not a model/production launch.
  positive(await launch(f.candidate, { direct: true }), []);
  const actual = await launch(binary);
  negative(actual, ['copy-exact-eof', 'seals-exact', 'hash-mismatch']);
  assert.doesNotMatch(actual.stderr, /hash-match|exec-attempt/);
});

for (const kind of ['symlink', 'fifo']) {
  test('01D2B1 candidate must be regular, no-follow and nonblocking: ' + kind, native, async t => {
    const f = fixture(t);
    const binary = verifier(f);
    const saved = f.candidate + '.saved';
    fs.renameSync(f.candidate, saved);
    if (kind === 'symlink') fs.symlinkSync(saved, f.candidate);
    else {
      const created = run('mkfifo', [f.candidate]);
      assert.equal(created.status, 0, created.stderr);
    }
    const actual = await launch(binary);
    negative(actual, ['candidate-rejected']);
    assert.doesNotMatch(actual.stderr, /copy-exact-eof|seals-exact|hash-match|exec-attempt/);
  });
}

for (const mode of ['replacement', 'mutation', 'shrink', 'grow']) {
  test('01D2B1 actual source ' + mode + ' during bounded copy is rejected before sealing', native, async t => {
    const f = fixture(t);
    const binary = verifier(f, 'COPY_PAUSE');
    const actual = await launch(binary, {
      mutate() {
        if (mode === 'replacement') {
          fs.renameSync(f.candidate, f.candidate + '.old');
          // Identical bytes at new inode must still be recognized as replacement.
          fs.writeFileSync(f.candidate, f.bytes, { mode: 0o755 });
        } else if (mode === 'mutation') {
          const fd = fs.openSync(f.candidate, 'r+');
          try { fs.writeSync(fd, Buffer.from([f.bytes[f.bytes.length - 1] ^ 1]), 0, 1, f.bytes.length - 1); }
          finally { fs.closeSync(fd); }
        } else {
          fs.truncateSync(f.candidate, f.bytes.length + (mode === 'grow' ? 1 : -1));
        }
      }
    });
    negative(actual, ['copy-paused', 'copy-or-source-identity-rejected']);
    assert.equal(actual.paused, true);
    assert.doesNotMatch(actual.stderr, /copy-exact-eof|seals-exact|hash-match|exec-attempt/);
  });
}

test('01D2B1 halted copy has a native two-second deadline and no candidate execution', native, async t => {
  const f = fixture(t);
  // Do not release the compile-only copy barrier. Verifier itself must exit,
  // not rely on the five-second JS safety kill.
  const actual = await launch(verifier(f, 'COPY_PAUSE'));
  negative(actual, ['copy-paused']);
  assert.equal(actual.status, 124);
  assert.doesNotMatch(actual.stderr, /copy-exact-eof|seals-exact|hash-match|exec-attempt/);
});

test('01D2B1 actual kernel F_ADD_SEALS refuses writable shared mapping (EBUSY)', native, async t => {
  const f = fixture(t);
  const actual = await launch(verifier(f, 'SEAL_REFUSAL'));
  negative(actual, ['copy-exact-eof', 'seal-kernel-ebusy']);
  assert.doesNotMatch(actual.stderr, /seals-exact|hash-match|exec-attempt/);
});

test('01D2B1 actual kernel F_GET_SEALS incomplete mask is rejected', native, async t => {
  const f = fixture(t);
  const actual = await launch(verifier(f, 'INCOMPLETE_SEALS'));
  negative(actual, ['copy-exact-eof', 'seal-kernel-incomplete']);
  assert.doesNotMatch(actual.stderr, /seals-exact|hash-match|exec-attempt/);
});

test('01D2B1 actual kernel rejects postseal write, truncate and grow before SHA256 and same-FD exec', native, async t => {
  const f = fixture(t);
  positive(await launch(verifier(f, 'SEALED_WRITES')), [
    'copy-exact-eof', 'seals-exact', 'sealed-write-eperm', 'sealed-shrink-eperm',
    'sealed-grow-eperm', 'hash-match', 'exec-attempt-same-sealed-fd'
  ]);
});

test('01D2B1 kernel denies AF_ALG after seal and userspace SHA256 still executes verified synthetic Q/A', native, async t => {
  const f = fixture(t);
  const actual = await launch(verifier(f, 'NO_AF_ALG'));
  positive(actual, [
    'copy-exact-eof', 'seals-exact', 'af-alg-denial-installed-after-seals',
    'af-alg-kernel-eperm', 'hash-match', 'exec-attempt-same-sealed-fd'
  ]);
  // An ambient denial is distinct from a positive prefilter socket baseline;
  // the claim is hashing/exec success despite an installed no-AF_ALG policy.
  assert.match(actual.stderr, /af-alg-prefilter-(?:positive|ambient-eperm|unavailable)\n/);
});

test('01D2B1 actual kernel hash read EBADF after seal prevents hash/exec, no fallback', native, async t => {
  const f = fixture(t);
  const actual = await launch(verifier(f, 'HASH_READ_FAULT'));
  negative(actual, ['copy-exact-eof', 'seals-exact', 'hash-read-kernel-ebadf']);
  assert.doesNotMatch(actual.stderr, /hash-match|exec-attempt/);
});

test('01D2B1 execveat denial via actual kernel seccomp after hash; no path fallback', native, async t => {
  const f = fixture(t);
  positive(await launch(verifier(f, '', 'baseline')), successful);
  const actual = await launch(verifier(f, 'EXEC_DENIAL'));
  negative(actual, [
    ...successful.slice(0, 3), 'exec-denial-installed-after-hash',
    'exec-attempt-same-sealed-fd', 'exec-returned-no-candidate', 'exec-kernel-eperm'
  ]);
});

// 2B2-1: use the same fixed component list and protected predicates as the
// product, against a compile-time fixture anchor owned by the CI caller.
// Directory ancestry above this fixture anchor is deliberately not claimed.
function protectedFixture(t) {
  const f = fixture(t);
  const anchor = path.join(f.dir, 'protected-anchor');
  const dirs = ['usr', 'libexec', 'orient', 'local-isolation'];
  const parents = [anchor];
  fs.mkdirSync(anchor, { mode: 0o700 });
  for (const name of dirs) {
    const next = path.join(parents.at(-1), name);
    fs.mkdirSync(next, { mode: 0o700 });
    parents.push(next);
  }
  const leaf = path.join(parents.at(-1), 'launcher');
  fs.copyFileSync(f.candidate, leaf);
  fs.chmodSync(leaf, 0o700);
  return { ...f, anchor, parents, leaf };
}

function protectedVerifier(f, expected = process.getuid(), extra = []) {
  const binary = path.join(f.dir, 'protected-verifier');
  compile([
    '-DORIENT_VERIFIED_EXEC_TEST',
    '-DORIENT_TEST_PROTECTED_ROOT=' + JSON.stringify(f.anchor),
    '-DORIENT_TEST_EXPECTED_UID=' + expected + 'U',
    '-DORIENT_TEST_PIN_SIZE=' + f.bytes.length + 'U',
    '-DORIENT_TEST_PIN_SHA256=' + JSON.stringify(f.digest),
    ...extra, SOURCE, '-o', binary
  ]);
  verifyStaticPie(binary);
  return binary;
}

test('2B2-1 protected walker positive matches pinned synthetic Q/A with real fstat', native, async t => {
  const f = protectedFixture(t);
  const binary = protectedVerifier(f);
  positive(await launch(binary, { runtimeEnv: { ORIENT_TEST_PROTECTED_ROOT: '/not-the-compiled-anchor', ORIENT_TEST_EXPECTED_UID: '0', EXPECTED_OWNER_UID: '0' } }), ['protected-path-ok', ...successful]);
  const extra = await launch(binary, { args: ['/not-the-compiled-anchor'] });
  negative(extra);
  assert.equal(extra.status, 1);
  assert.equal(extra.stderr, '');
});

const protectedCases = [
  ['anchor group writable', f => fs.chmodSync(f.anchor, 0o720), 'protected-path-rejected'],
  ['anchor other writable', f => fs.chmodSync(f.anchor, 0o702), 'protected-path-rejected'],
  ['ancestor group writable', f => fs.chmodSync(f.parents[2], 0o720), 'protected-path-rejected'],
  ['ancestor other writable', f => fs.chmodSync(f.parents[3], 0o702), 'protected-path-rejected'],
  ['anchor symbolic link', f => {
    const renamed = f.anchor + '-real';
    fs.renameSync(f.anchor, renamed);
    fs.symlinkSync(renamed, f.anchor);
  }, 'protected-path-rejected'],
  ['ancestor symbolic link', f => {
    const old = f.parents[2], renamed = old + '-real';
    fs.renameSync(old, renamed);
    fs.symlinkSync(renamed, old);
  }, 'protected-path-rejected'],
  ['missing component', f => fs.renameSync(f.parents[2], f.parents[2] + '-moved'), 'protected-path-rejected'],
  ['leaf symbolic link', f => { fs.unlinkSync(f.leaf); fs.symlinkSync(f.candidate, f.leaf); }, 'candidate-rejected'],
  ['leaf hardlink', f => fs.linkSync(f.leaf, path.join(f.dir, 'extra-link')), 'candidate-rejected'],
  ['leaf group writable', f => fs.chmodSync(f.leaf, 0o720), 'candidate-rejected'],
  ['leaf other writable', f => fs.chmodSync(f.leaf, 0o702), 'candidate-rejected'],
  ['leaf setuid', f => fs.chmodSync(f.leaf, 0o4700), 'candidate-rejected'],
  ['leaf setgid', f => fs.chmodSync(f.leaf, 0o2700), 'candidate-rejected'],
  ['leaf wrong size', f => fs.truncateSync(f.leaf, f.bytes.length - 1), 'candidate-rejected'],
  ['leaf missing', f => fs.unlinkSync(f.leaf), 'candidate-rejected'],
  ['leaf same-size wrong digest', f => {
    const changed = Buffer.from(f.bytes);
    changed[changed.length - 1] ^= 1;
    fs.writeFileSync(f.leaf, changed);
  }, 'hash-mismatch']
];
for (const [name, change, receipt] of protectedCases) {
  test('2B2-1 rejects ' + name + ' before exec', native, async t => {
    const f = protectedFixture(t);
    const binary = protectedVerifier(f);
    change(f);
    const result = await launch(binary);
    negative(result, [receipt]);
    assert.doesNotMatch(result.stderr, /exec-attempt-same-sealed-fd/);
    // Exact status rules out an accidental timeout or test trace failure.
    assert.equal(result.status, 1);
  });
}

test('2B2-1 wrong expected UID is rejected by actual anchor fstat before exec', native, async t => {
  const f = protectedFixture(t);
  const uid = process.getuid();
  const binary = protectedVerifier(f, uid === 0 ? 1 : 0);
  const result = await launch(binary, { runtimeEnv: { ORIENT_TEST_EXPECTED_UID: String(uid), EXPECTED_OWNER_UID: String(uid) } });
  negative(result, ['protected-path-rejected']);
  assert.equal(result.status, 1);
  assert.doesNotMatch(result.stderr, /exec-attempt-same-sealed-fd/);
});

test('2B2-1 pure ownership/mode/shape policy on synthetic stat values, product UID and component constants fixed', native, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orient-verified-policy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const source = path.join(dir, 'policy.c');
  const binary = path.join(dir, 'policy');
  fs.writeFileSync(source, `
#define main orient_verifier_main
#include "${SOURCE}"
#undef main
#include <assert.h>
#include <stdlib.h>
int main(int argc, char **argv) {
    if (argc != 2) return 2;
    unsigned n = (unsigned)atoi(argv[1]);
    const uid_t expected = 0;
    struct stat leaf = { .st_mode = S_IFREG | 0755, .st_uid = 0, .st_nlink = 1, .st_size = PIN_SIZE };
    struct stat dir = { .st_mode = S_IFDIR | 0755, .st_uid = 0, .st_nlink = 2 };
    assert(EXPECTED_OWNER_UID == 0);
    assert(!strcmp(protected_anchor, "/"));
    assert(sizeof(product_dirs)/sizeof(product_dirs[0]) == 4);
    assert(!strcmp(product_dirs[0],"usr")&&!strcmp(product_dirs[1],"libexec")&&
           !strcmp(product_dirs[2],"orient")&&!strcmp(product_dirs[3],"local-isolation"));
    assert(dir_ok(&dir,expected) && leaf_ok(&leaf,expected));
    struct stat named = dir;
    assert(same_dir(&dir,&named,expected));
    if (n>=14 && n<=18) {
        switch(n) {
            case 14: named.st_dev++; break;
            case 15: named.st_ino++; break;
            case 16: named.st_mode ^= S_IXUSR; break;
            case 17: named.st_uid++; break;
            case 18: named.st_gid++; break;
        }
        assert(!same_dir(&dir,&named,expected));
        return 0;
    }
    switch(n) {
        case 1: dir.st_uid=1; break;
        case 2: dir.st_mode|=S_IWGRP; break;
        case 3: dir.st_mode|=S_IWOTH; break;
        case 4: dir.st_mode=S_IFLNK|0755; break;
        case 5: leaf.st_uid=1; break;
        case 6: leaf.st_mode|=S_IWGRP; break;
        case 7: leaf.st_mode|=S_IWOTH; break;
        case 8: leaf.st_mode|=S_ISUID; break;
        case 9: leaf.st_mode|=S_ISGID; break;
        case 10: leaf.st_nlink=2; break;
        case 11: leaf.st_size--; break;
        case 12: leaf.st_mode=S_IFDIR|0755; break;
        case 13: leaf.st_mode=S_IFLNK|0755; break;
        default: return 2;
    }
    if (n<=4) { assert(!dir_ok(&dir,expected)); assert(leaf_ok(&leaf,expected)); }
    else { assert(dir_ok(&dir,expected)); assert(!leaf_ok(&leaf,expected)); }
    return 0;
}
`);
  compile([source, '-o', binary]);
  for (let n = 1; n <= 18; n++) {
    await t.test('policy mutation ' + n, () => {
      const result = run(binary, [String(n)]);
      assert.equal(result.status, 0, result.stderr);
    });
  }
});

test('2B2-1 protected seam unavailable to production and mutually exclusive with legacy fixture', native, t => {
  const f = protectedFixture(t);
  const common = [
    '-DORIENT_TEST_PROTECTED_ROOT=' + JSON.stringify(f.anchor),
    '-DORIENT_TEST_EXPECTED_UID=' + process.getuid() + 'U'
  ];
  const noTest = run('cc', ['-std=gnu11', ...common, SOURCE, '-o', path.join(f.dir, 'invalid-product')]);
  assert.notEqual(noTest.status, 0);
  assert.match(noTest.stderr, /Fixture seams require ORIENT_VERIFIED_EXEC_TEST/);
  const mixed = run('cc', [
    '-std=gnu11', '-DORIENT_VERIFIED_EXEC_TEST', ...common,
    '-DORIENT_TEST_CANDIDATE_PATH=' + JSON.stringify(f.candidate), SOURCE, '-o', path.join(f.dir, 'invalid-mixed')
  ]);
  assert.notEqual(mixed.status, 0);
  assert.match(mixed.stderr, /Fixture path modes are mutually exclusive/);
  const partial = run('cc', ['-std=gnu11', '-DORIENT_VERIFIED_EXEC_TEST', common[0], SOURCE, '-o', path.join(f.dir,'invalid-partial')]);
  assert.notEqual(partial.status,0);
  assert.match(partial.stderr, /Protected fixture root and UID must be defined together/);
});
