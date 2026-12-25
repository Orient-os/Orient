# Local isolation 01D1 — native diagnostic candidate, disabled

01D1 is a native Linux x86_64 synthetic probe only, not a model, provider,
account, chat, or release enablement. **seccomp مش netns ولا إثبات منع egress شامل.**
It reduces kernel syscall surface after trusted bootstrap; it does not prove
whole-system information-flow isolation or protect against an operating-system
owner or compromised trusted broker.

## Evidence and trust boundary

The native executable has a trusted, single-threaded broker and a worker forked
before any untrusted input. The broker constructs a private pathname UDS
directory (0700) and stream socket (0600), preconnects and preaccepts the sole
intended channel, verifies AF_UNIX/SOCK_STREAM and peer UID/PID, then removes
the endpoint and closes the listener. The worker sets parent-death protection,
replaces stdio with /dev/null, retains only the identity-pinned connected FD 3,
closes all other descriptors with close_range, and audits the exact FD
inventory, type, identity and flags via /proc/self/fd. No IP socket is opened
by the production bootstrap. A native test independently opens and inherits a
real AF_INET socket and checks its closure before filter installation.

The worker installs no_new_privs and a default-deny filter with TSYNC success
defined as return zero, native x86_64 architecture guard (other architectures
killed), and x32 rejection. It rechecks NoNewPrivs/Seccomp and peer credentials
before reading any frame. A fresh 32-byte OS-random generation is inherited
from the trusted broker and compared before READY. The protocol accepts one
fixed synthetic request byte Q and returns A only after successful worker exit.
Failure, peer mismatch, generation mismatch, and deadline do not cause fallback.
READY is control, not a model answer. The broker is trusted and unfiltered;
its only protocol has no network delegation or general-purpose tool operations.

Allowed worker operations are read/write/close/getsockopt on the preconnected
FD 3, exit/exit_group/sigreturn and prctl state getters. No socket, socketpair,
accept, connect, bind, listen, descriptor acquisition/transfer, execve/execveat,
io_uring, fork, clone or clone3 are allowed by production policy. Seccomp cannot
dereference sockaddr/pathname pointers; the filter does not pretend to
validate them. The preconnected peer is tested before payload, and the
listener never survives to the worker. Same-UID hostile processes and privileged
operating-system control remain outside this narrow guarantee.

## Build and pin gate

There is deliberately no executable artifact in the source commit and no
dynamic hash override. A source digest or a hash computed from an arbitrary
local compiler at runtime is not a binary identity pin. GCC/binutils/glibc
versions vary across Ubuntu runners and developer hosts. A reviewed immutable
artifact produced by a pinned toolchain, its code-pinned exact binary digest,
and an execution mechanism that binds verification to the bytes executed are
separate prerequisites. This candidate's launcher.js rejects all calls with
no native execution path; no positive wrapper launch or binary-mismatch
execution test is claimed until the artifact and execution binding are approved.

The production BPF table is emitted into the real executable's
`.orient_seccomp` ELF section. The tests extract the compiled section using
`objcopy` (without modifying the executed file), compare every byte against
a separately specified 39-instruction x86_64 table, and separately compare
the fork-test variant with its four additional instructions. This is policy
evidence, not a hash pin for the complete native artifact. Two builds in a
verified identical container image pinned by image digest remain unverified
until such a build environment is approved and actually used.

Native fixture compilation uses the existing compiler (no package installation,
sudo, provider or model). A production-policy fixture and a separately named
compile-only fork variant exercise the actual policy. The fork variant exists
only for inherited-filter and i386 SIGSYS tests and is not linked into the
production launcher. Fault variants are also compile-only fixture artifacts.
The native suite requires a genuine rootless Linux x86_64 kernel; missing
support or ambient denial fails the native test rather than reporting success.
Code compilation alone does not demonstrate a sandbox. Ubuntu 22.04/24.04
diagnostic results from a separate workflow do not substitute for this
candidate's exact policy and launcher acceptance.

Run the candidate's focused suite:

```sh
node --test test/integration/local-isolation-linux.integration.test.js
```

The full Node test discovery includes this file; no existing workflow, app,
guard, coordinator, Ollama, or provider implementation is changed.
