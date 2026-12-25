#define _GNU_SOURCE
#include "launcher-pin.h"
#include "vendor/rfc6234-sha256.h"

#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <linux/capability.h>
#include <linux/memfd.h>
#include <signal.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/types.h>
#include <unistd.h>

#if !defined(__linux__) || !defined(__x86_64__) || defined(__ILP32__)
#error "ORIENT 01D2B1 supports native Linux x86_64 only"
#endif

/* Old userspace headers do not necessarily name the kernel's MFD_EXEC flag.
 * Request the exact executable-memfd mode; unsupported or forbidden kernels
 * fail closed. Do not retry with different flags or change vm.memfd_noexec. */
#ifndef MFD_EXEC
#define MFD_EXEC 0x0010U
#endif

#if !defined(ORIENT_VERIFIED_EXEC_TEST) && (defined(ORIENT_TEST_CANDIDATE_PATH) || defined(ORIENT_TEST_PROTECTED_ROOT) || defined(ORIENT_TEST_EXPECTED_UID) || defined(ORIENT_TEST_PIN_SIZE) || defined(ORIENT_TEST_PIN_SHA256) || defined(ORIENT_TEST_COPY_PAUSE) || defined(ORIENT_TEST_SEAL_REFUSAL) || defined(ORIENT_TEST_INCOMPLETE_SEALS) || defined(ORIENT_TEST_SEALED_WRITES) || defined(ORIENT_TEST_HASH_READ_FAULT) || defined(ORIENT_TEST_NO_AF_ALG) || defined(ORIENT_TEST_EXEC_DENIAL))
#error "Fixture seams require ORIENT_VERIFIED_EXEC_TEST and are not product runtime options"
#endif

#ifdef ORIENT_VERIFIED_EXEC_TEST
#if defined(ORIENT_TEST_PROTECTED_ROOT) != defined(ORIENT_TEST_EXPECTED_UID)
#error "Protected fixture root and UID must be defined together"
#endif
#if defined(ORIENT_TEST_PROTECTED_ROOT) && defined(ORIENT_TEST_CANDIDATE_PATH)
#error "Fixture path modes are mutually exclusive"
#endif
#if !defined(ORIENT_TEST_CANDIDATE_PATH) && !defined(ORIENT_TEST_PROTECTED_ROOT)
#error "Fixture candidate path must be fixed at compile time"
#endif
#if defined(ORIENT_TEST_PIN_SIZE) != defined(ORIENT_TEST_PIN_SHA256)
#error "Fixture pin size and digest must be defined together"
#endif
#ifdef ORIENT_TEST_PIN_SIZE
#define PIN_SIZE ORIENT_TEST_PIN_SIZE
#define PIN_SHA ORIENT_TEST_PIN_SHA256
#else
#define PIN_SIZE ORIENT_LOCAL_ISOLATION_LAUNCHER_SIZE
#define PIN_SHA ORIENT_LOCAL_ISOLATION_LAUNCHER_SHA256
#endif
static int write_all(int fd, const unsigned char *p, size_t len);
/* A test receipt is evidence: report its complete write or stop fail-closed. */
#define TRACE(s) do { static const unsigned char msg[] = s "\n"; if (write_all(STDERR_FILENO, msg, sizeof(msg)-1) != 0) _exit(125); } while (0)
#else
#define PIN_SIZE ORIENT_LOCAL_ISOLATION_LAUNCHER_SIZE
#define PIN_SHA ORIENT_LOCAL_ISOLATION_LAUNCHER_SHA256
#define TRACE(s) ((void)0)
#endif

#if defined(ORIENT_TEST_EXEC_DENIAL) || defined(ORIENT_TEST_NO_AF_ALG)
#include <linux/filter.h>
#include <linux/seccomp.h>
#ifdef ORIENT_TEST_EXEC_DENIAL
static int deny_one_syscall(unsigned nr)
{
    struct sock_filter ins[] = {
        BPF_STMT(BPF_LD|BPF_W|BPF_ABS, offsetof(struct seccomp_data, nr)),
        BPF_JUMP(BPF_JMP|BPF_JEQ|BPF_K, nr, 0, 1),
        BPF_STMT(BPF_RET|BPF_K, SECCOMP_RET_ERRNO|EPERM),
        BPF_STMT(BPF_RET|BPF_K, SECCOMP_RET_ALLOW)
    };
    struct sock_fprog p = { .len = 4, .filter = ins };
    return syscall(SYS_seccomp, SECCOMP_SET_MODE_FILTER, 0, &p) == 0 ? 0 : -1;
}
#endif
#ifdef ORIENT_TEST_NO_AF_ALG
/* Test-only denial canary; neither socket headers nor calls enter product. */
#include <sys/socket.h>
static int deny_af_alg(void)
{
    struct sock_filter ins[] = {
        BPF_STMT(BPF_LD|BPF_W|BPF_ABS, offsetof(struct seccomp_data, nr)),
        BPF_JUMP(BPF_JMP|BPF_JEQ|BPF_K, SYS_socket, 0, 3),
        BPF_STMT(BPF_LD|BPF_W|BPF_ABS, offsetof(struct seccomp_data, args[0])),
        BPF_JUMP(BPF_JMP|BPF_JEQ|BPF_K, AF_ALG, 0, 1),
        BPF_STMT(BPF_RET|BPF_K, SECCOMP_RET_ERRNO|EPERM),
        BPF_STMT(BPF_RET|BPF_K, SECCOMP_RET_ALLOW)
    };
    struct sock_fprog p = { .len = 6, .filter = ins };
    return syscall(SYS_seccomp, SECCOMP_SET_MODE_FILTER, 0, &p) == 0 ? 0 : -1;
}
#endif
#endif

#define SEALS (F_SEAL_WRITE | F_SEAL_GROW | F_SEAL_SHRINK | F_SEAL_SEAL)
#define CHUNK_BYTES 16384U
#define DEADLINE_SECONDS 2U
_Static_assert(PIN_SIZE > 0 && PIN_SIZE <= 16U * 1024U * 1024U, "pin size outside bounded verifier contract");
_Static_assert(sizeof(PIN_SHA) == 65, "pin SHA256 must contain 64 hex digits");

static int exact_regular(const struct stat *st)
{
    return S_ISREG(st->st_mode) && st->st_nlink == 1 &&
        !(st->st_mode & (S_ISUID|S_ISGID)) && st->st_size == (off_t)PIN_SIZE;
}

static int same_source(const struct stat *a, const struct stat *b)
{
    return exact_regular(b) && a->st_dev == b->st_dev && a->st_ino == b->st_ino &&
        a->st_size == b->st_size && a->st_mode == b->st_mode &&
        a->st_uid == b->st_uid && a->st_gid == b->st_gid &&
        a->st_mtim.tv_sec == b->st_mtim.tv_sec && a->st_mtim.tv_nsec == b->st_mtim.tv_nsec &&
        a->st_ctim.tv_sec == b->st_ctim.tv_sec && a->st_ctim.tv_nsec == b->st_ctim.tv_nsec;
}

/* The legacy path-only fixture deliberately retains its original proof
 * boundary. Production and the independent protected fixture use one walker
 * and identical stat predicates; their only difference is the compile-time
 * anchor and expected owner. No mutable caller input selects either. */
#if defined(ORIENT_PROTECTED_WALK) || defined(EXPECTED_OWNER_UID)
#error "Internal protected path constants cannot be supplied by the caller"
#endif
#if !defined(ORIENT_VERIFIED_EXEC_TEST) || defined(ORIENT_TEST_PROTECTED_ROOT)
#define ORIENT_PROTECTED_WALK 1
#ifdef ORIENT_VERIFIED_EXEC_TEST
#define EXPECTED_OWNER_UID ((uid_t)ORIENT_TEST_EXPECTED_UID)
_Static_assert((uintmax_t)ORIENT_TEST_EXPECTED_UID < (uintmax_t)(uid_t)-1,
               "Fixture expected UID outside valid range");
static const char protected_anchor[] = ORIENT_TEST_PROTECTED_ROOT;
#else
#define EXPECTED_OWNER_UID ((uid_t)0)
_Static_assert(EXPECTED_OWNER_UID == 0, "Product path owner must be root");
static const char protected_anchor[] = "/";
#endif
static const char *const product_dirs[] = { "usr", "libexec", "orient", "local-isolation" };
_Static_assert(sizeof(product_dirs)/sizeof(product_dirs[0]) == 4,
               "Product path must have exactly four directory components");

static int dir_ok(const struct stat *st, uid_t expected)
{
    return S_ISDIR(st->st_mode) && st->st_uid == expected &&
        !(st->st_mode & (S_IWGRP|S_IWOTH));
}

static int leaf_ok(const struct stat *st, uid_t expected)
{
    return exact_regular(st) && st->st_uid == expected &&
        !(st->st_mode & (S_IWGRP|S_IWOTH));
}

/* The name must still refer to the checked opened directory. Metadata
 * relevant to path protection and identity must agree; directory times/size
 * are not compared because ordinary entry changes are independent of this
 * policy. Parent descriptors remain open until the relative check finishes. */
static int same_dir(const struct stat *opened, const struct stat *named,
                    uid_t expected)
{
    return dir_ok(opened, expected) && dir_ok(named, expected) &&
        opened->st_dev == named->st_dev && opened->st_ino == named->st_ino &&
        opened->st_mode == named->st_mode && opened->st_uid == named->st_uid &&
        opened->st_gid == named->st_gid;
}

static int protected_directory(int fd, int parent, const char *name)
{
    struct stat opened, named;
    return fstat(fd, &opened) == 0 &&
        fstatat(parent, name, &named, AT_SYMLINK_NOFOLLOW) == 0 &&
        same_dir(&opened, &named, EXPECTED_OWNER_UID);
}
#endif

/* Product traverses only the fixed /usr/libexec/orient/local-isolation
 * hierarchy. The protected fixture uses the same walker starting at its
 * explicitly compiled fixture anchor; ancestry above that anchor is outside
 * the fixture claim. Actual product installation is independently trusted. */
static int open_parent(const char **leaf)
{
    const int flags = O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_NONBLOCK|O_CLOEXEC;
#ifdef ORIENT_PROTECTED_WALK
    if (protected_anchor[0] != '/') return -1;
    int dir = open(protected_anchor, flags);
    if (dir < 0 || !protected_directory(dir, AT_FDCWD, protected_anchor)) {
        if (dir >= 0) close(dir);
        TRACE("protected-path-rejected");
        return -1;
    }
    for (size_t i = 0; i < sizeof(product_dirs)/sizeof(product_dirs[0]); ++i) {
        int next = openat(dir, product_dirs[i], flags);
        int ok = next >= 0 && protected_directory(next, dir, product_dirs[i]);
        int closed = close(dir);
        if (!ok || closed != 0) {
            if (next >= 0) close(next);
            TRACE("protected-path-rejected");
            return -1;
        }
        dir = next;
    }
    *leaf = "launcher";
    TRACE("protected-path-ok");
    return dir;
#else
    static char fixture[] = ORIENT_TEST_CANDIDATE_PATH;
    char *slash = strrchr(fixture, '/');
    if (!slash || slash == fixture || !slash[1]) return -1;
    *slash = 0;
    *leaf = slash + 1;
    return open(fixture, flags);
#endif
}

static int write_all(int fd, const unsigned char *p, size_t len)
{
    while (len) {
        ssize_t n = write(fd, p, len);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) return -1;
        p += (size_t)n;
        len -= (size_t)n;
    }
    return 0;
}

static ssize_t read_retry(int fd, void *p, size_t len)
{
    ssize_t n;
    do { n = read(fd, p, len); } while (n < 0 && errno == EINTR);
    return n;
}

/* Copy exactly pinned size then require actual EOF. No hash or exec can occur
 * until the complete snapshot is present and the original FD/path identity
 * has been rechecked. A later source mutation cannot modify sealed bytes. */
static int copy_exact(int source, int snapshot)
{
    unsigned char bytes[CHUNK_BYTES];
    size_t remaining = PIN_SIZE;
#ifdef ORIENT_TEST_COPY_PAUSE
    int paused = 0;
#endif
    while (remaining) {
        size_t want = remaining < sizeof(bytes) ? remaining : sizeof(bytes);
        ssize_t n = read_retry(source, bytes, want);
        if (n <= 0 || (size_t)n > want || write_all(snapshot, bytes, (size_t)n) != 0) return -1;
        remaining -= (size_t)n;
#ifdef ORIENT_TEST_COPY_PAUSE
        if (!paused) {
            unsigned char go;
            TRACE("copy-paused");
            if (read_retry(3, &go, 1) != 1 || go != 'G') return -1;
            paused = 1;
        }
#endif
    }
    return read_retry(source, bytes, 1) == 0 ? 0 : -1;
}

static int seal_snapshot(int fd)
{
#ifdef ORIENT_TEST_SEAL_REFUSAL
    /* Real kernel refusal: a writable shared mapping prevents F_SEAL_WRITE. */
    void *map = mmap(NULL, PIN_SIZE, PROT_READ|PROT_WRITE, MAP_SHARED, fd, 0);
    if (map == MAP_FAILED) return -1;
    errno = 0;
    int rc = fcntl(fd, F_ADD_SEALS, SEALS);
    int saved = errno;
    (void)munmap(map, PIN_SIZE);
    if (rc == -1 && saved == EBUSY) TRACE("seal-kernel-ebusy");
    return -1;
#else
#ifdef ORIENT_TEST_INCOMPLETE_SEALS
    if (fcntl(fd, F_ADD_SEALS, SEALS & ~F_SEAL_WRITE) != 0) return -1;
#else
    if (fcntl(fd, F_ADD_SEALS, SEALS) != 0) return -1;
#endif
    int actual = fcntl(fd, F_GET_SEALS);
    if (actual != SEALS) {
#ifdef ORIENT_TEST_INCOMPLETE_SEALS
        if (actual == (SEALS & ~F_SEAL_WRITE)) TRACE("seal-kernel-incomplete");
#endif
        return -1;
    }
    struct stat st;
    if (fstat(fd, &st) != 0 || !S_ISREG(st.st_mode) || st.st_size != (off_t)PIN_SIZE) return -1;
    TRACE("seals-exact");
#ifdef ORIENT_TEST_SEALED_WRITES
    unsigned char c = 0;
    errno = 0;
    if (pwrite(fd, &c, 1, 0) != -1 || errno != EPERM) return -1;
    TRACE("sealed-write-eperm");
    errno = 0;
    if (ftruncate(fd, (off_t)PIN_SIZE-1) != -1 || errno != EPERM) return -1;
    TRACE("sealed-shrink-eperm");
    errno = 0;
    if (ftruncate(fd, (off_t)PIN_SIZE+1) != -1 || errno != EPERM) return -1;
    TRACE("sealed-grow-eperm");
#endif
    return 0;
#endif
}

static int hex_digit(unsigned char c)
{
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    return -1;
}

/* Hash only the verified sealed descriptor with the unchanged vendored
 * RFC 6234 SHA-256 implementation. No runtime crypto library, crypto socket,
 * provider, external process, mutable pathname, or fallback. */
static int hash_snapshot(int fd)
{
    SHA256Context context;
    unsigned char bytes[CHUNK_BYTES], digest[SHA256HashSize];
    if (fcntl(fd, F_GET_SEALS) != SEALS || lseek(fd, 0, SEEK_SET) != 0 ||
        SHA256Reset(&context) != shaSuccess) return -1;
#ifdef ORIENT_TEST_NO_AF_ALG
    errno = 0;
    long before = syscall(SYS_socket, AF_ALG, SOCK_SEQPACKET|SOCK_CLOEXEC, 0);
    if (before >= 0) {
        if (close((int)before) != 0) return -1;
        TRACE("af-alg-prefilter-positive");
    } else if (errno == EPERM) {
        TRACE("af-alg-prefilter-ambient-eperm");
    } else {
        TRACE("af-alg-prefilter-unavailable");
    }
    if (deny_af_alg() != 0) return -1;
    TRACE("af-alg-denial-installed-after-seals");
    errno = 0;
    if (syscall(SYS_socket, AF_ALG, SOCK_SEQPACKET|SOCK_CLOEXEC, 0) != -1 || errno != EPERM)
        return -1;
    TRACE("af-alg-kernel-eperm");
#endif
#ifdef ORIENT_TEST_HASH_READ_FAULT
    /* Actually invalidate the verified FD, not a mocked hash return. The
       same read used below must fail in the kernel with EBADF. */
    if (close(fd) != 0) return -1;
#endif
    size_t remaining = PIN_SIZE;
    while (remaining) {
        ssize_t n = read_retry(fd, bytes, remaining < sizeof(bytes) ? remaining : sizeof(bytes));
        if (n <= 0 || (size_t)n > remaining) {
#ifdef ORIENT_TEST_HASH_READ_FAULT
            if (n == -1 && errno == EBADF) TRACE("hash-read-kernel-ebadf");
#endif
            return -1;
        }
        remaining -= (size_t)n;
        if (SHA256Input(&context, bytes, (unsigned int)n) != shaSuccess) return -1;
    }
    if (read_retry(fd, bytes, 1) != 0 || SHA256Result(&context, digest) != shaSuccess) return -1;
    unsigned difference = 0;
    for (size_t i = 0; i < sizeof(digest); ++i) {
        int high = hex_digit(PIN_SHA[2*i]), low = hex_digit(PIN_SHA[2*i+1]);
        if (high < 0 || low < 0) return -1;
        difference |= digest[i] ^ (unsigned)((high << 4) | low);
    }
    if (difference != 0) {
        TRACE("hash-mismatch");
        return -1;
    }
    TRACE("hash-match");
    return 0;
}

static int close_except_snapshot(int fd)
{
    if (fd < 3) return -1;
    if (fd > 3 && syscall(SYS_close_range, 3U, (unsigned)fd-1U, 0U) != 0) return -1;
    if (syscall(SYS_close_range, (unsigned)fd+1U, UINT_MAX, 0U) != 0) return -1;
    return fcntl(fd, F_GETFD) == FD_CLOEXEC ? 0 : -1;
}

static void deadline(int signum)
{
    (void)signum;
    _exit(124);
}

/* A preparation deadline must not become the candidate's inherited alarm.
 * Block first so expiry in the cancellation window is an explicit rejection.
 * A zero remaining timer, pending signal or failed signal operation refuses
 * exec. Restore the unblocked state before exec; the candidate owns its timer. */
static int finish_preparation_deadline(void)
{
    sigset_t alarm_set, pending;
    if (sigemptyset(&alarm_set) != 0 || sigaddset(&alarm_set, SIGALRM) != 0 ||
        sigprocmask(SIG_BLOCK, &alarm_set, NULL) != 0) return -1;
    unsigned remaining = alarm(0);
    if (remaining == 0 || sigpending(&pending) != 0 || sigismember(&pending, SIGALRM) != 0) return -1;
    return sigprocmask(SIG_UNBLOCK, &alarm_set, NULL);
}

static int unprivileged(void)
{
    struct __user_cap_header_struct header = { .version = _LINUX_CAPABILITY_VERSION_3, .pid = 0 };
    struct __user_cap_data_struct caps[_LINUX_CAPABILITY_U32S_3] = {{0}};
    if (getuid() == 0 || getuid() != geteuid() || getgid() != getegid() ||
        syscall(SYS_capget, &header, caps) != 0) return 0;
    for (size_t i = 0; i < _LINUX_CAPABILITY_U32S_3; ++i)
        if (caps[i].effective || caps[i].permitted || caps[i].inheritable) return 0;
    return 1;
}

int main(int argc, char **argv)
{
    (void)argv;
    if (argc != 1 || !unprivileged()) return 1;
    for (int fd = 0; fd < 3; ++fd) if (fcntl(fd, F_GETFD) < 0) return 1;
    sigset_t signals;
    struct sigaction action = { .sa_handler = deadline };
    if (sigemptyset(&action.sa_mask) != 0 || sigaction(SIGALRM, &action, NULL) != 0 ||
        sigemptyset(&signals) != 0 || sigaddset(&signals, SIGALRM) != 0 ||
        sigprocmask(SIG_UNBLOCK, &signals, NULL) != 0) return 1;
    alarm(DEADLINE_SECONDS);
    /* Minimize same-UID /proc and ptrace exposure while preparing the snapshot.
       The verifier's installation is separately trusted; root is out of scope. */
    if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0 ||
        prctl(PR_SET_DUMPABLE, 0, 0, 0, 0) != 0 ||
        prctl(PR_GET_DUMPABLE, 0, 0, 0, 0) != 0) return 1;

    const char *leaf = NULL;
    int dir = open_parent(&leaf);
    if (dir < 0) return 1;
    int source = openat(dir, leaf, O_RDONLY|O_NOFOLLOW|O_NONBLOCK|O_CLOEXEC);
    int snapshot = -1, result = 1;
    struct stat initial, final, current, sealed;
    if (source < 0 || fstat(source, &initial) != 0 || !exact_regular(&initial)) {
        TRACE("candidate-rejected");
        goto out;
    }
#ifdef ORIENT_PROTECTED_WALK
    if (!leaf_ok(&initial, EXPECTED_OWNER_UID)) {
        TRACE("candidate-rejected");
        goto out;
    }
#endif
    snapshot = (int)syscall(SYS_memfd_create, "orient-reviewed-launcher", MFD_ALLOW_SEALING|MFD_CLOEXEC|MFD_EXEC);
    if (snapshot < 3 || copy_exact(source, snapshot) != 0 ||
        fstat(source, &final) != 0 || !same_source(&initial, &final) ||
        fstatat(dir, leaf, &current, AT_SYMLINK_NOFOLLOW) != 0 || !same_source(&initial, &current)) {
        TRACE("copy-or-source-identity-rejected");
        goto out;
    }
    TRACE("copy-exact-eof");
    if (close(source) != 0) goto out;
    source = -1;
    if (close(dir) != 0) goto out;
    dir = -1;

    if (seal_snapshot(snapshot) != 0 || hash_snapshot(snapshot) != 0 ||
        fcntl(snapshot, F_GET_SEALS) != SEALS || fstat(snapshot, &sealed) != 0 ||
        !S_ISREG(sealed.st_mode) || sealed.st_size != (off_t)PIN_SIZE ||
        close_except_snapshot(snapshot) != 0) goto out;
#ifdef ORIENT_TEST_EXEC_DENIAL
    if (deny_one_syscall(SYS_execveat) != 0) goto out;
    TRACE("exec-denial-installed-after-hash");
#endif
    char *const fixed_argv[] = { "orient-local-isolation-launcher", NULL };
    char *const fixed_env[] = { "PATH=/usr/bin:/bin", "LC_ALL=C", "LANG=C", "TZ=UTC", NULL };
    if (finish_preparation_deadline() != 0) goto out;
    TRACE("exec-attempt-same-sealed-fd");
    syscall(SYS_execveat, snapshot, "", fixed_argv, fixed_env, AT_EMPTY_PATH);
#ifdef ORIENT_TEST_EXEC_DENIAL
    int exec_error = errno;
#endif
    TRACE("exec-returned-no-candidate");
#ifdef ORIENT_TEST_EXEC_DENIAL
    if (exec_error == EPERM) TRACE("exec-kernel-eperm");
#endif
out:
    if (snapshot >= 0) close(snapshot);
    if (source >= 0) close(source);
    if (dir >= 0) close(dir);
    return result;
}
