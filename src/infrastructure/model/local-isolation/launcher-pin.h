#ifndef ORIENT_LOCAL_ISOLATION_LAUNCHER_PIN_H
#define ORIENT_LOCAL_ISOLATION_LAUNCHER_PIN_H

/*
 * 01D-2A: independently inspected, stripped Linux x86_64 diagnostic
 * candidate. This record is not a runtime import, installed artifact,
 * installer, verifier, execution permission or product activation.
 * Two reproducible builds were made on one runner (not independent builds).
 *
 * Reviewed source commit: ff37e8a160313446363f06291fecdaae9553c20d
 * Source tree: e4a431cd6bd8f8583960303c6a9c2b5a5d830f07
 * OCI linux/amd64 image:
 *   docker.io/library/gcc@sha256:8a3332cd18b3eb6f4e36f092e99b9e6f2f4b9cae7571a6538c7c6c4958d8c10b
 * OCI index: sha256:5a07fd96b737548c7e4a006560bbec0b7b9ee49903d23b25d0241def7d372567
 * OCI config: sha256:d6f88364c98b24e2ce51ce88ac0ff95d90eae6ada4fb862dddfc10f9dbb81748
 * gcc 14.4.0; binutils 2.44-3; libc6 and libc6-dev 2.41-12+deb13u6.
 * Build in the pinned read-only image with network=none, separate
 * read-only /src and writable /out mounts, non-root, umask 022,
 * PATH=/usr/local/bin:/usr/bin:/bin HOME=/tmp TMPDIR=/tmp LC_ALL=C TZ=UTC,
 * SOURCE_DATE_EPOCH from the reviewed source commit's committer timestamp.
 *
 * Exact compile and strip commands (one invocation per clean build):
 * /usr/local/bin/gcc -std=gnu11 -O2 -Wall -Wextra -Werror \
 *   -static-pie -fPIE -march=x86-64 -mtune=generic \
 *   -ffile-prefix-map=/src=. -fdebug-prefix-map=/src=. -fmacro-prefix-map=/src=. \
 *   -fno-ident -Wl,--build-id=none,-z,relro,-z,now,-z,noexecstack \
 *   /src/linux-launcher.c /src/linux-seccomp.c -o /out/launcher
 * strip --strip-all /out/launcher
 *
 * Pre-strip launcher SHA256: 4459a212cdd6f659afb076cb980ea43a8ef6f8f3ec9b0a237576a15c8376d125
 * .text and .orient_seccomp were byte-identical before/after stripping.
 * .orient_seccomp: 312 bytes; checked against the reviewed test literal.
 * Policy test blob: c101990f8d99d361c4c52ffd86fd2c8d88065047
 *
 * Diagnostic commit: 4659081bc11d66be5aca57cdd1b3bf7b90c33423
 * GitHub Actions run: 51777278581; build job: 160068240167
 * Original artifact ID: 17845527111 (temporary CI retention; not distribution)
 * ZIP size: 340666 bytes; SHA256:
 * c7763df942d62632f623e2d50503427aa34b0728b857f735a2a48cf5ca7c5d4e
 *
 * The verifier must treat this compiled-in pin as exact, not read an
 * environment, configuration or user-selected digest at runtime.
 */
#define ORIENT_LOCAL_ISOLATION_LAUNCHER_SIZE 737960U
#define ORIENT_LOCAL_ISOLATION_LAUNCHER_SHA256 \
    "41a882ab400593f984a5a26ce13cdcaac716e092362367b71dd7c36934ba2e9f"
#define ORIENT_LOCAL_ISOLATION_POLICY_SIZE 312U
#define ORIENT_LOCAL_ISOLATION_POLICY_SHA256 \
    "5cd38a0c4efc2a19ec13de1bdbe71b2bf4aa905b7b63689e9581d09cc40c0050"

#endif /* ORIENT_LOCAL_ISOLATION_LAUNCHER_PIN_H */
