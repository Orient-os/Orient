#define _GNU_SOURCE
#include "linux-seccomp.h"

#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <sys/syscall.h>
#include <unistd.h>

#if !defined(__linux__) || !defined(__x86_64__) || defined(__ILP32__)
#error "ORIENT 01D1 supports native Linux x86_64 only"
#endif

/* No pathname, sockaddr or pointer inspection is attempted in BPF. The only
 * socket is preconnected and authenticated by the trusted native bootstrap. */
static int exact_fds(const struct stat *expected)
{
    DIR *dir = opendir("/proc/self/fd");
    if (!dir) return -1;
    const int scan = dirfd(dir);
    int seen = 0, ok = 1;
    for (;;) {
        errno = 0;
        struct dirent *de = readdir(dir);
        if (!de) {
            if (errno) ok = 0;
            break;
        }
        char *end;
        long fd = strtol(de->d_name, &end, 10);
        if (*end || fd < 0 || fd == scan) continue;
        if (fd > ORIENT_CONTROL_FD) { ok = 0; break; }
        struct stat st;
        if (fstat((int)fd, &st) != 0) { ok = 0; break; }
        int flags = fcntl((int)fd, F_GETFL);
        if (flags < 0) { ok = 0; break; }
        if (fd < ORIENT_CONTROL_FD) {
            struct stat null_st;
            if (stat("/dev/null", &null_st) != 0 || !S_ISCHR(st.st_mode) ||
                st.st_dev != null_st.st_dev || st.st_ino != null_st.st_ino ||
                st.st_rdev != null_st.st_rdev || (flags & O_ACCMODE) != O_RDWR) {
                ok = 0; break;
            }
        } else if (!S_ISSOCK(st.st_mode) || st.st_dev != expected->st_dev ||
                   st.st_ino != expected->st_ino || (flags & O_ACCMODE) != O_RDWR ||
                   fcntl((int)fd, F_GETFD) != FD_CLOEXEC) {
            ok = 0; break;
        }
        seen |= 1 << fd;
    }
    if (closedir(dir) != 0) ok = 0;
    errno = 0;
    if (fcntl(scan, F_GETFD) != -1 || errno != EBADF) ok = 0;
    return ok && seen == 15 ? 0 : -1;
}

int orient_prepare_worker_fd(int connected_fd, const struct stat *expected)
{
    if (!expected || connected_fd < ORIENT_CONTROL_FD) return -1;
    if (connected_fd != ORIENT_CONTROL_FD) {
        if (dup3(connected_fd, ORIENT_CONTROL_FD, O_CLOEXEC) != ORIENT_CONTROL_FD ||
            close(connected_fd) != 0) return -1;
    } else if (fcntl(ORIENT_CONTROL_FD, F_SETFD, FD_CLOEXEC) != 0) return -1;
    int null_fd = open("/dev/null", O_RDWR | O_CLOEXEC | O_NOFOLLOW);
    if (null_fd < 0) return -1;
    for (int fd = 0; fd < ORIENT_CONTROL_FD; ++fd)
        if (null_fd != fd && dup2(null_fd, fd) != fd) return -1;
    if (null_fd >= ORIENT_CONTROL_FD && close(null_fd) != 0) return -1;
    if (syscall(SYS_close_range, 4U, ~0U, 0U) != 0) return -1;
    return exact_fds(expected);
}

int orient_verify_peer(int fd, pid_t pid, uid_t uid)
{
    int type = 0, domain = 0;
    socklen_t len = sizeof(domain);
    if (getsockopt(fd, SOL_SOCKET, SO_DOMAIN, &domain, &len) != 0 ||
        len != sizeof(domain) || domain != AF_UNIX) return -1;
    len = sizeof(type);
    if (getsockopt(fd, SOL_SOCKET, SO_TYPE, &type, &len) != 0 ||
        len != sizeof(type) || type != SOCK_STREAM) return -1;
    struct ucred peer;
    len = sizeof(peer);
    if (getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &peer, &len) != 0 ||
        len != sizeof(peer) || peer.pid != pid || peer.uid != uid) return -1;
    return 0;
}

#define LOAD_NR BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr))
#define LOAD_ARG(n) BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[n]))
#define JEQ(v, yes, no) BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, (v), (yes), (no))
#define ALLOW BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW)
#define DENY BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM)
#define ALLOW_NR(n) JEQ((n), 0, 1), ALLOW
/* FD argument is an int in kernel ABI. No pointer arguments are interpreted. */
#define ALLOW_FD(n) JEQ((n), 0, 4), LOAD_ARG(0), JEQ(ORIENT_CONTROL_FD, 0, 1), ALLOW, DENY

/* Exact bytes are preserved in a separately identifiable ELF section.
 * Integration tests extract this section from the compiled executable and
 * compare it against an independently specified expected instruction table. */
static const struct sock_filter code[]
    __attribute__((section(".orient_seccomp"), used, aligned(8))) = {
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, arch)),
        JEQ(AUDIT_ARCH_X86_64, 1, 0),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
        LOAD_NR,
        BPF_JUMP(BPF_JMP | BPF_JSET | BPF_K, 0x40000000U, 0, 1),
        DENY,
        /* Only connected UDS FD 3 and termination; no creation of any FD. */
        ALLOW_FD(SYS_read),
        ALLOW_FD(SYS_write),
        ALLOW_FD(SYS_close),
        ALLOW_FD(SYS_getsockopt),
        ALLOW_NR(SYS_exit),
        ALLOW_NR(SYS_exit_group),
        ALLOW_NR(SYS_rt_sigreturn),
#ifdef ORIENT_ISOLATION_TEST_FORK
        /* ONLY linked into independently named test helper, never production.
         * Needed to test inherited filter and i386 kill in a child. */
        ALLOW_NR(SYS_fork),
        ALLOW_NR(SYS_wait4),
#endif
        JEQ(SYS_prctl, 0, 5),
        LOAD_ARG(0),
        JEQ(PR_GET_NO_NEW_PRIVS, 2, 0),
        JEQ(PR_GET_SECCOMP, 1, 0),
        DENY,
        ALLOW,
        DENY
};

int orient_install_seccomp(void)
{
    struct sock_fprog program = {
        .len = (unsigned short)(sizeof(code) / sizeof(code[0])),
        .filter = (struct sock_filter *)code
    };
    if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0) return -1;
    /* TSYNC can return a positive offending TID; zero alone is success. */
    if (syscall(SYS_seccomp, SECCOMP_SET_MODE_FILTER, SECCOMP_FILTER_FLAG_TSYNC,
                &program) != 0) return -1;
    if (prctl(PR_GET_NO_NEW_PRIVS, 0, 0, 0, 0) != 1 ||
        prctl(PR_GET_SECCOMP, 0, 0, 0, 0) != 2) return -1;
    return 0;
}
