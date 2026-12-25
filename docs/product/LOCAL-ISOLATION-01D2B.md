# ORIENT local isolation 01D-2B1 / 2B2-1 — verifier source and protected-path evidence

**Not installed, imported, wired, or activated.** 2B2-1 is limited to
protected-path verification; subsequent integration remains paused. No
provider, model, chat readiness, app, runtime, existing launcher or CI change
is part of this slice. The existing JS launcher remains unavailable; these
files do not provide a product command or executable distribution.

## Reviewed pin and trust boundary

The separate P record, `launcher-pin.h`, fixes the stripped diagnostic candidate
at 737,960 bytes, SHA-256
`41a882ab400593f984a5a26ce13cdcaac716e092362367b71dd7c36934ba2e9f`,
and the 312-byte policy at
`5cd38a0c4efc2a19ec13de1bdbe71b2bf4aa905b7b63689e9581d09cc40c0050`.
It records the reviewed source commit, toolchain/platform image and exact
build commands. Two reproducible builds ran on **one runner**, not independent
builds. Shosho independently inspected the actual ZIP bytes, launcher digest,
ELF static PIE properties, exact 312-byte policy against the reviewed literal,
and .text/policy equality before and after stripping; she did not independently
rebuild. P is a record, not an installer, executable, or activation permission.

The verifier must itself be obtained from a separately reviewed, owner-approved
trusted installation. Its executable and protected ancestors must be root-owned
and not writable by the runtime, without setuid or root execution. No installer,
verifier artifact pin, or trust establishment is implemented here. Missing
trusted verifier means unavailable. This is not security against the OS owner
or root. The worker isolation claim remains:

**seccomp مش netns ولا إثبات منع egress شامل**

## Native snapshot and execute contract

The production source selects only the compile-time path
`/usr/libexec/orient/local-isolation/launcher`, not argv, environment, user
configuration, search path, or a caller-supplied digest. It starts at the fixed root anchor and walks exactly four compile-time
components, all root-owned and neither group- nor other-writable, with
O_DIRECTORY/O_NOFOLLOW. For each opened directory, compare fstat with
fstatat(AT_SYMLINK_NOFOLLOW) of the name relative to the still-open parent
(or the fixed anchor). Type, owner, mode, device, inode and group must match.
Directory size/time are not compared. Then it
opens the candidate O_RDONLY|O_NOFOLLOW|O_NONBLOCK|O_CLOEXEC. The file must be
regular, single-linked (`st_nlink == 1`), exactly the pinned size, root-owned
and protected against runtime writes; hard-linked and setuid/setgid candidates
are rejected. Missing/incorrect
installation fails closed. Rootless execution requires matching real/effective
identity, non-root UID and no effective/permitted/inheritable capabilities.
NoNewPrivs and non-dumpable preparation reduce privilege/FD exposure.

Copy the candidate through its opened FD to a new executable memfd requesting
MFD_EXEC|MFD_ALLOW_SEALING|MFD_CLOEXEC. Unsupported kernels or noexec policy
denial are failures: no flag retry, sysctl alteration, temporary executable,
or pathname fallback. Copy bounded chunks up to exactly N bytes then require
actual EOF; compare original FD and current leaf identity, size, owner, mode and
ctime/mtime. Replacement, shrink, growth, or detected mutation during the copy
is rejected. The final trust decision is the immutable copied bytes, not a
claim that metadata can detect all source changes. An unprivileged source rename
or subsequent byte change cannot modify the verified sealed snapshot.

Apply and retrieve the exact mask F_SEAL_WRITE|F_SEAL_GROW|F_SEAL_SHRINK|
F_SEAL_SEAL; verify sealed regular size N; only then hash the memfd bytes using
the vendored RFC 6234 userspace SHA-256 implementation before the launcher's
worker seccomp. This replaces the previously proposed AF_ALG kernel interface,
which the Linux kernel documentation now marks deprecated
(https://docs.kernel.org/crypto/userspace-if.html). Product hashing uses no
crypto sockets, runtime crypto library, external process, network, or fallback.
Verify the exact digest and recheck
seals/size before closing all extra FDs. Execute the **same** sealed descriptor
with execveat(fd, "", fixed argv, fixed sanitized env, AT_EMPTY_PATH), with
CLOEXEC and no pathname retry. Digest mismatch or any kernel failure exits
without executing the candidate or producing answer text. The standalone
verifier has a two-second preparation deadline; it cancels its prospective alarm
with SIGALRM blocked, rejects an expired or pending deadline, then restores the
unblocked signal mask before `execveat`. It does not transfer an armed alarm to
the candidate. This is not a claim that the future
entire 2B2 startup/shutdown path is wired or satisfies its budget.

The pre-exec verifier is single-threaded trusted native code; the candidate's
own previously reviewed bootstrap and worker filter execute after the
verification. This source never enables a local model or changes readiness.

## Independently identified vendored implementation

Official libgit2 v1.9.7 commit
`49e408b3208bc3093757a1c2db938d3590f3f412`, under
`src/util/hash/rfc6234/`. The two source files were obtained from GitHub's
contents API and the official raw URLs; byte equality and Git blob SHA-1
were independently checked before amalgamation.

- [sha.h](https://raw.githubusercontent.com/libgit2/libgit2/49e408b3208bc3093757a1c2db938d3590f3f412/src/util/hash/rfc6234/sha.h):
  9,163 bytes, blob `0fbcc50d399d9223e415df70d3c064891fe0e5a9`,
  raw SHA-256 `137fbf064d7168c033551d8302bce635721cceb9423b8d4bd5182afbaec12af7`.
- [sha224-256.c](https://raw.githubusercontent.com/libgit2/libgit2/49e408b3208bc3093757a1c2db938d3590f3f412/src/util/hash/rfc6234/sha224-256.c):
  18,746 bytes, blob `ad965347f901ca145b57687cd70537be67600c2a`,
  raw SHA-256 `737751645f71f5289fdbed4e0b387aa7ee3a1c66820da42e5c88515b4331ea51`.

Deterministic transformation: concatenate the exact raw `sha.h` bytes (including
its final LF), followed by the exact raw `sha224-256.c` bytes after removing
the one line `#include "sha.h"` and its trailing LF. No algorithm edits,
assembly, extra dependency, reformatting, or additional source changes to the
upstream implementation. Output `vendor/rfc6234-sha256.h`: **27,892 bytes**,
SHA-256 `294f3701abc35c7ffd1a73e1c56ab1a28c0efc000b04defcf716d43b6cdc82dd`.
The upstream trailing blank line is intentionally retained. For the committed
source-only diff, run `bash scripts/ci/check-local-verified-exec-diff.sh BASE_SHA HEAD_SHA`:
it checks the exact vendored Git blob digest and mode before excluding only
that literal path from `git diff --check`. No CI workflow is changed.

The full original IETF Trust 2011 copyright, authorship, three-clause BSD
license conditions and disclaimer are preserved verbatim in the source;
any eventual binary distribution must also reproduce those license notices
in its documentation or accompanying materials. This is standard upstream
C, not an independently authored cryptographic algorithm. The source alone
does not establish certification or independent cryptographic audit.

The test checks the exact amalgamation digest, SHA-256 known-answer vectors
(empty, abc, standard long message, million a) from the NIST/RFC 6234 examples
(https://www.rfc-editor.org/rfc/rfc6234.html), each with six streaming chunk
sizes, and differential comparisons against system `sha256sum` for 24
deterministic sizes from 0 through 10 MiB (including padding/block and
copy-chunk boundaries), each with four streaming chunk sizes.

## Focused native evidence

Build fixtures are temporary, separately compiled inert static PIE Q/A ELFs
with compile-time test-only path and pin values. Product build rejects fixture
definitions unless explicitly compiled as a test variant; there are no
runtime test switches. The synthetic positive uses an actual kernel memfd,
seals, vendored SHA-256 and same-FD execveat, fixed environment, and closes inherited extra
FDs. Static PIE artifacts are inspected as ELF64 DYN x86-64 with no PT_INTERP
or DT_NEEDED. The production verifier binary has no socket/bind/accept4 symbols. The exact product compile rejects argv overrides; fixture success is
not proof of an installed exact product verifier. The legacy 2B1 path-only
fixture intentionally bypasses protected path checks. A separate, mutually
exclusive 2B2-1 compile-time protected-root fixture uses the same directory
walker and leaf predicates as production. The fixture anchor and expected UID
are compile-time constants available only in ORIENT_VERIFIED_EXEC_TEST; the
ancestry above that fixture anchor is out of its proof boundary. Production
anchor, four directory literals and UID=0 are tested in the production build;
there is no runtime path or owner override. Definitions of either fixture seam
in production, simultaneous seams, or a partial protected seam refuse compile.

The protected fixture walks an actual caller-owned hierarchy using the kernel
fstat/fstatat and O_NOFOLLOW. Positive synthetic Q/A uses the same sealed-FD
path. Independent negatives: group/other writable anchor and ancestors,
anchor/ancestor symlink, missing ancestor, leaf symlink, hard link,
group/other-write, setuid/setgid, missing/size/digest mismatch and a wrong
expected owner on a real opened anchor. Each refuses before candidate
execution with no request or stdout. Actual runtime environment or argv
changes cannot select the compiled root or UID. Pure dir_ok, leaf_ok and
same_dir tests use deliberately constructed struct stat values to test each
policy condition and identity mismatch separately, including UID mismatches
on leaf metadata, without pretending the fixture is root-owned.

Not verified: real fstat of a root-owned installed hierarchy and leaf on a
product device, trusted installation of the verifier, or any root execution
(which remains expressly prohibited). The protected fixture demonstrates the
shared walker/predicates using a caller-owned anchor and compile-time test UID,
not root-owned installation.

Real kernel negatives include wrong initial size, same-size tamper (direct
unverified synthetic fixture RED control), symlink/FIFO, synchronized actual
replacement/mutation/shrink/growth during copying, a withheld copy-barrier
deadline, F_ADD_SEALS EBUSY from a writable shared mapping, F_GET_SEALS actual
incomplete mask, and postseal write/shrink/grow EPERM. Separate compile-only
variants install a kernel policy denying AF_ALG socket acquisition (the
userspace hash and synthetic same-FD execution must still succeed), actually
invalidate the sealed FD to obtain a kernel EBADF from the hash read, or deny
execveat with a kernel filter after hash; actual stage receipts must prove
the intended fault. Baseline ambient AF_ALG denial is reported separately
from a positive baseline, not falsely attributed to the new filter. Neither
the socket canary nor its filter is compiled into the production verifier.
Every negative asserts nonzero normal exit, empty stdout and no synthetic
request delivery. Ambient failures or unsupported actual kernel operations do
not count as a pass for the affected test. Rootless native Linux x86_64 is the
only implementation target.

Run the focused test:

```sh
node --test test/integration/local-isolation-verified-exec.integration.test.js
```

The full Node discovery includes it; no workflows are changed. The prior
01D-2B1 manual diagnostic [run 51821604360](https://github.com/Orient-os/Orient/actions/runs/51821604360)
proved exact pinned stripped launcher/policy, same-size tamper rejection and
actual READY/A in the pinned image for reviewed head 7225a32f using the
**legacy path-only** fixture. This is not evidence of installation or of the
2B2-1 protected-root fixture; it cannot authorize product installation,
model/provider wiring or activation. No rerun of that workflow is implied by
this source change.
