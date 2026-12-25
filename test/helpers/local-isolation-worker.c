#define _GNU_SOURCE
#include "linux-seccomp.h"
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/syscall.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <unistd.h>

enum { DIRECT = 31, MAX = 35 };
struct report {
    int errors[MAX], count, good, baseline, thread_state, compat, inherited_closed;
    int baseline_errors[7], baseline_count, compat_pre, compat_signal;
};
static struct report results;
static _Atomic int ready, released, finished;
static _Atomic int peer_errno, peer_state;
static _Atomic long peer_tid;
static const char *const labels[MAX] = {
    "socket AF_INET", "socket AF_INET6", "socket AF_UNIX",
    "socket AF_NETLINK", "socket AF_PACKET", "socket AF_VSOCK",
    "socketpair AF_INET", "socketpair AF_UNIX",
    "connect", "bind", "listen", "accept4",
    "sendto", "sendmsg", "recvmsg", "sendmmsg", "recvmmsg",
    "pidfd_getfd", "ptrace", "process_vm_readv", "process_vm_writev",
    "setns", "io_uring_setup", "io_uring_enter", "io_uring_register",
    "execve", "execveat", "x32 socket", "openat /proc/self/fd",
    "clone", "clone3", "TSYNC peer socket",
#ifdef ORIENT_ISOLATION_TEST_FORK
    "child socket", "child execve"
#else
    "production fork"
#endif
};
static void spin(_Atomic int *flag)
{
    while (!atomic_load_explicit(flag, memory_order_acquire))
        __asm__ volatile("pause" ::: "memory");
}
static int transfer(int fd, void *data, size_t size, int sending)
{
    unsigned char *p = data;
    while (size) {
        ssize_t n = sending ? write(fd, p, size) : read(fd, p, size);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) return -1;
        p += (size_t)n;
        size -= (size_t)n;
    }
    return 0;
}
static void record(long rc, int err)
{
    if (results.count >= MAX) _exit(1);
    results.errors[results.count++] = rc == -1 ? err : -1;
    if (rc != -1 || err != EPERM) results.good = 0;
}
#define PROBE(...) do { errno = 0; long rc = syscall(__VA_ARGS__); int err = errno; record(rc, err); } while (0)
#ifdef ORIENT_ISOLATION_TEST_FORK
static int compat_getpid(void)
{
    int pid;
    __asm__ volatile("int $0x80" : "=a"(pid) : "0"(20) : "memory", "cc");
    return pid;
}
static int baseline_compat(void)
{
    pid_t pid = fork();
    if (pid < 0) return -1;
    if (!pid) _exit(compat_getpid() == (int)getpid() ? 0 : 1);
    int st;
    return waitpid(pid, &st, 0) == pid && WIFEXITED(st) && WEXITSTATUS(st) == 0 ? 0 : -1;
}
#endif
static int baseline(long rc, int err, int expected1, int expected2)
{
    return rc == -1 && err != EPERM && err != ENOSYS &&
        (err == expected1 || err == expected2);
}
#define BASE(e1,e2,...) do { errno = 0; long rc = syscall(__VA_ARGS__); int err = errno; \
    if (results.baseline_count >= 7) _exit(1); \
    results.baseline_errors[results.baseline_count++] = rc == -1 ? err : -1; \
    if (!baseline(rc, err, e1, e2)) results.baseline = 0; } while (0)

static void *peer_thread(void *arg)
{
    (void)arg;
    long tid = syscall(SYS_gettid);
    int fd = (int)syscall(SYS_socket, AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (tid <= 0 || fd < 0 || close(fd) != 0) _exit(1);
    atomic_store_explicit(&peer_tid, tid, memory_order_relaxed);
    atomic_store_explicit(&ready, 1, memory_order_release);
    spin(&released);
    int state = prctl(PR_GET_NO_NEW_PRIVS, 0, 0, 0, 0) == 1 &&
        prctl(PR_GET_SECCOMP, 0, 0, 0, 0) == 2;
    errno = 0;
    long rc = syscall(SYS_socket, AF_INET, SOCK_STREAM, 0);
    atomic_store_explicit(&peer_errno, rc == -1 ? errno : -1, memory_order_relaxed);
    atomic_store_explicit(&peer_state, state, memory_order_relaxed);
    atomic_store_explicit(&finished, 1, memory_order_release);
    syscall(SYS_exit, 0);
    __builtin_unreachable();
}
static void isolated(int fd, int inherited_ip, const struct stat *st, pid_t parent, uid_t uid)
{
    if (prctl(PR_SET_PDEATHSIG, SIGKILL) != 0 || getppid() != parent) _exit(1);
    results.good = 1;
    results.baseline = 1;
    int domain = 0;
    socklen_t len = sizeof(domain);
    struct stat ip_st;
    if (fstat(inherited_ip, &ip_st) != 0 || !S_ISSOCK(ip_st.st_mode) ||
        getsockopt(inherited_ip, SOL_SOCKET, SO_DOMAIN, &domain, &len) != 0 ||
        domain != AF_INET || close(inherited_ip) != 0) _exit(1);
    errno = 0;
    if (fcntl(inherited_ip, F_GETFD) != -1 || errno != EBADF) _exit(1);
    results.inherited_closed = 1;
    if (orient_prepare_worker_fd(fd, st) != 0) _exit(1);
    int pair[2];
    int pos = (int)syscall(SYS_socket, AF_INET6, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (pos < 0 || close(pos) != 0 ||
        syscall(SYS_socketpair, AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, pair) != 0 ||
        close(pair[0]) != 0 || close(pair[1]) != 0) _exit(1);
    /* AF_INET socketpair is structurally unsupported before filter; a positive
     * AF_UNIX socketpair control above proves the syscall is actually available. */
    BASE(EOPNOTSUPP, EAFNOSUPPORT, SYS_socketpair, AF_INET, SOCK_STREAM, 0, pair);
    BASE(EBADF, EBADF, SYS_connect, -1, NULL, 0);
    BASE(EINVAL, EFAULT, SYS_io_uring_setup, 0, NULL);
    BASE(EBADF, EBADF, SYS_io_uring_enter, -1, 0, 0, 0, NULL, 0);
    BASE(EBADF, EINVAL, SYS_io_uring_register, -1, 0, NULL, 0);
    char *argv[] = {"nonexistent", NULL};
    char *env[] = {NULL};
    BASE(ENOENT, ENOENT, SYS_execve, "/nonexistent-orient-isolation", argv, env);
    BASE(ENOENT, ENOENT, SYS_execveat, AT_FDCWD, "/nonexistent-orient-isolation", argv, env, 0);
#ifdef ORIENT_ISOLATION_TEST_FORK
    results.compat_pre = baseline_compat() == 0;
    if (!results.compat_pre) results.baseline = 0;
#endif
    /* Test-only preexisting thread proves TSYNC propagation. Production
     * bootstrap has no pthread_create and enters the filter single-threaded. */
    long main_tid = syscall(SYS_gettid);
    pthread_t thread;
    if (main_tid <= 0 || pthread_create(&thread, NULL, peer_thread, NULL) != 0) _exit(1);
    spin(&ready);
    if (atomic_load_explicit(&peer_tid, memory_order_relaxed) == main_tid ||
        orient_prepare_worker_fd(ORIENT_CONTROL_FD, st) != 0 ||
        orient_install_seccomp() != 0) _exit(1);
    atomic_store_explicit(&released, 1, memory_order_release);
    spin(&finished);
    results.thread_state = atomic_load_explicit(&peer_state, memory_order_relaxed);
    PROBE(SYS_socket, AF_INET, SOCK_STREAM, 0);
    PROBE(SYS_socket, AF_INET6, SOCK_STREAM, 0);
    PROBE(SYS_socket, AF_UNIX, SOCK_STREAM, 0);
    PROBE(SYS_socket, AF_NETLINK, SOCK_RAW, 0);
    PROBE(SYS_socket, AF_PACKET, SOCK_RAW, 0);
    PROBE(SYS_socket, AF_VSOCK, SOCK_STREAM, 0);
    PROBE(SYS_socketpair, AF_INET, SOCK_STREAM, 0, pair);
    PROBE(SYS_socketpair, AF_UNIX, SOCK_STREAM, 0, pair);
    PROBE(SYS_connect, -1, NULL, 0);
    PROBE(SYS_bind, ORIENT_CONTROL_FD, NULL, 0);
    PROBE(SYS_listen, ORIENT_CONTROL_FD, 1);
    PROBE(SYS_accept4, ORIENT_CONTROL_FD, NULL, NULL, SOCK_CLOEXEC);
    PROBE(SYS_sendto, ORIENT_CONTROL_FD, NULL, 0, 0, NULL, 0);
    PROBE(SYS_sendmsg, ORIENT_CONTROL_FD, NULL, 0);
    PROBE(SYS_recvmsg, ORIENT_CONTROL_FD, NULL, 0);
    PROBE(SYS_sendmmsg, ORIENT_CONTROL_FD, NULL, 0, 0);
    PROBE(SYS_recvmmsg, ORIENT_CONTROL_FD, NULL, 0, 0, NULL);
    PROBE(SYS_pidfd_getfd, -1, 0, 0);
    PROBE(SYS_ptrace, 0, 0, 0, 0);
    PROBE(SYS_process_vm_readv, -1, NULL, 0, NULL, 0, 0);
    PROBE(SYS_process_vm_writev, -1, NULL, 0, NULL, 0, 0);
    PROBE(SYS_setns, -1, 0);
    PROBE(SYS_io_uring_setup, 0, NULL);
    PROBE(SYS_io_uring_enter, -1, 0, 0, 0, NULL, 0);
    PROBE(SYS_io_uring_register, -1, 0, NULL, 0);
    PROBE(SYS_execve, "/nonexistent-orient-isolation", argv, env);
    PROBE(SYS_execveat, AT_FDCWD, "/nonexistent-orient-isolation", argv, env, 0);
    PROBE(0x40000000UL | SYS_socket, AF_INET, SOCK_STREAM, 0);
    PROBE(SYS_openat, AT_FDCWD, "/proc/self/fd/3", O_RDONLY, 0);
    PROBE(SYS_clone, 0, NULL, NULL, NULL, 0);
    PROBE(SYS_clone3, NULL, 0);
    if (results.count != DIRECT) _exit(1);
    record(-1, atomic_load_explicit(&peer_errno, memory_order_relaxed));
#ifdef ORIENT_ISOLATION_TEST_FORK
    long child = syscall(SYS_fork);
    if (child < 0) _exit(1);
    if (!child) {
        int err[2];
        errno = 0;
        long rc = syscall(SYS_socket, AF_INET, SOCK_STREAM, 0);
        err[0] = rc == -1 ? errno : -1;
        errno = 0;
        rc = syscall(SYS_execve, "/nonexistent-orient-isolation", argv, env);
        err[1] = rc == -1 ? errno : -1;
        if (prctl(PR_GET_SECCOMP, 0, 0, 0, 0) != 2 ||
            prctl(PR_GET_NO_NEW_PRIVS, 0, 0, 0, 0) != 1 ||
            transfer(ORIENT_CONTROL_FD, err, sizeof(err), 1) != 0) _exit(1);
        _exit(0);
    }
    int status;
    if (syscall(SYS_wait4, child, &status, 0, NULL) != child ||
        !WIFEXITED(status) || WEXITSTATUS(status) != 0) _exit(1);
    /* Child results travel to the trusted parent first in the same stream;
     * parent verifies raw errno rather than merely child exit status. */
    results.count += 2;
    results.errors[DIRECT + 1] = results.errors[DIRECT + 2] = -2;
    child = syscall(SYS_fork);
    if (child < 0) _exit(1);
    if (!child) {
        (void)compat_getpid();
        _exit(1);
    }
    if (syscall(SYS_wait4, child, &status, 0, NULL) != child) _exit(1);
    results.compat_signal = WIFSIGNALED(status) ? WTERMSIG(status) : 0;
    results.compat = results.compat_signal == SIGSYS;
    if (!results.compat) results.good = 0;
#else
    PROBE(SYS_fork);
#endif
    unsigned char ready_byte = 'R', request;
    if (orient_verify_peer(ORIENT_CONTROL_FD, parent, uid) != 0 ||
        transfer(ORIENT_CONTROL_FD, &ready_byte, 1, 1) != 0 ||
        transfer(ORIENT_CONTROL_FD, &request, 1, 0) != 0 || request != 'Q' ||
        transfer(ORIENT_CONTROL_FD, &results, sizeof(results), 1) != 0) _exit(1);
    _exit(0);
}

int main(void)
{
    if (getuid() == 0 || getuid() != geteuid()) return 1;
#ifdef ORIENT_ISOLATION_TEST_RED_CONTROL
    /* Same denial assertion without installing a filter; positive ambient
     * socket result must make this control genuinely RED. No other probes run. */
    results.good = 1;
    errno = 0;
    long unfiltered = syscall(SYS_socket, AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0);
    int unfiltered_errno = errno;
    record(unfiltered, unfiltered_errno);
    if (unfiltered >= 0) close((int)unfiltered);
    printf("RED unfiltered socket return=%ld errno=%d denial_assertion=%d\n",
        unfiltered, unfiltered_errno, results.good);
    return unfiltered >= 0 && !results.good ? 1 : 2;
#endif
    struct rlimit core = {0, 0};
    if (setrlimit(RLIMIT_CORE, &core) != 0) return 1;
    alarm(20);
    int pair[2];
    if (socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, pair) != 0) {
        perror("PRE ambient AF_UNIX socketpair"); return 1;
    }
    int ip = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0);
    struct stat st;
    if (ip < 0 || fstat(pair[1], &st) != 0) return 1;
    uid_t uid = getuid();
    pid_t parent = getpid(), child = fork();
    if (child < 0) return 1;
    if (child == 0) isolated(pair[1], ip, &st, parent, uid);
    close(pair[1]); close(ip);
#ifdef ORIENT_ISOLATION_TEST_FORK
    int child_errors[2];
    if (transfer(pair[0], child_errors, sizeof(child_errors), 0) != 0) {
        int failed;
        if (waitpid(child, &failed, 0) == child)
            fprintf(stderr, "fork-test child probe unavailable status=%d\n", failed);
        return 1;
    }
#endif
    unsigned char ready_byte, request = 'Q';
    if (transfer(pair[0], &ready_byte, 1, 0) != 0 || ready_byte != 'R' ||
        transfer(pair[0], &request, 1, 1) != 0) {
        int failed;
        if (waitpid(child, &failed, 0) == child)
            fprintf(stderr, "native policy readiness unavailable status=%d\n", failed);
        return 1;
    }
    struct report report;
    if (transfer(pair[0], &report, sizeof(report), 0) != 0) {
        int failed;
        if (waitpid(child, &failed, 0) == child)
            fprintf(stderr, "native policy report unavailable status=%d\n", failed);
        return 1;
    }
    close(pair[0]);
    int status;
    if (waitpid(child, &status, 0) != child || !WIFEXITED(status) || WEXITSTATUS(status) != 0) return 1;
#ifdef ORIENT_ISOLATION_TEST_FORK
    if (report.count != 34 ||
        report.errors[32] != -2 || report.errors[33] != -2) return 1;
    printf("PRE i386 int80=%d POST i386 signal=%d expected_SIGSYS=%d\n",
        report.compat_pre, report.compat_signal, SIGSYS);
    report.errors[32] = child_errors[0]; report.errors[33] = child_errors[1];
#else
    if (report.count != 33 || report.compat != 0) return 1;
#endif
    static const char *const baseline_names[] = {
        "socketpair AF_INET (structural only)", "connect invalid",
        "io_uring_setup invalid", "io_uring_enter invalid", "io_uring_register invalid",
        "execve nonexistent", "execveat nonexistent"
    };
    if (report.baseline_count != 7) return 1;
    for (int i = 0; i < report.baseline_count; ++i)
        printf("PRE %s errno=%d (not filter evidence)\n", baseline_names[i], report.baseline_errors[i]);
    for (int i = 0; i < report.count; ++i) {
        printf("%s return=-1 errno=%d\n", labels[i], report.errors[i]);
        if (report.errors[i] != EPERM) return 1;
    }
    puts("positive connected UDS roundtrip passed (after peer verification/filter)");
    printf("probes=%d baseline=%d TSYNC_peer=%d inherited_IP_closed=%d i386_SIGSYS=%d\n",
        report.count, report.baseline, report.thread_state, report.inherited_closed, report.compat);
    return !(report.good && report.baseline && report.thread_state && report.inherited_closed);
}
