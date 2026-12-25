#define _GNU_SOURCE
#include "linux-seccomp.h"

#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/random.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <unistd.h>

#ifdef ORIENT_ISOLATION_TEST_FILTER_FAILURE
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <stddef.h>
#include <sys/syscall.h>
#endif

#define GENERATION_BYTES 32
#define DEADLINE_SECONDS 5

static volatile sig_atomic_t timed_out;
static void deadline(int sig) { (void)sig; timed_out = 1; }

static int transfer(int fd, void *data, size_t size, int sending)
{
    unsigned char *p = data;
    while (size) {
        if (timed_out) return -1;
        ssize_t n = sending ? write(fd, p, size) : read(fd, p, size);
        if (n < 0 && errno == EINTR && !timed_out) continue;
        if (n <= 0 || timed_out) return -1;
        p += (size_t)n;
        size -= (size_t)n;
    }
    return 0;
}

static int generation(unsigned char value[GENERATION_BYTES])
{
    size_t off = 0;
    while (off < GENERATION_BYTES) {
        if (timed_out) return -1;
        ssize_t n = getrandom(value + off, GENERATION_BYTES - off, 0);
        if (n < 0 && errno == EINTR && !timed_out) continue;
        if (n <= 0 || timed_out) return -1;
        off += (size_t)n;
    }
    return 0;
}

#ifdef ORIENT_ISOLATION_TEST_FILTER_FAILURE
/* Preexisting filter in the test variant makes the real installation call
 * fail with EPERM. It is not a runtime switch or injectable production seam. */
static int force_install_failure(void)
{
    struct sock_filter ins[] = {
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_seccomp, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW)
    };
    struct sock_fprog p = { .len = 4, .filter = ins };
    return prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0 ||
           syscall(SYS_seccomp, SECCOMP_SET_MODE_FILTER, 0, &p) != 0;
}
#endif

static void worker(int fd, const struct stat *identity, pid_t parent, uid_t uid,
                   const unsigned char nonce[GENERATION_BYTES])
{
    if (prctl(PR_SET_PDEATHSIG, SIGKILL) != 0 || getppid() != parent) _exit(1);
#ifdef ORIENT_ISOLATION_TEST_EARLY_CRASH
    _exit(13);
#endif
#ifdef ORIENT_ISOLATION_TEST_TIMEOUT
    for (;;) pause();
#endif
    if (orient_prepare_worker_fd(fd, identity) != 0) _exit(1);
#ifdef ORIENT_ISOLATION_TEST_FILTER_FAILURE
    if (force_install_failure() != 0) _exit(1);
#endif
    if (orient_install_seccomp() != 0) {
#ifdef ORIENT_ISOLATION_TEST_FILTER_FAILURE
        _exit(14);
#else
        _exit(1);
#endif
    }
#ifdef ORIENT_ISOLATION_TEST_WRONG_PEER
    parent = -1;
#endif
    /* No worker content read before actual kernel peer verification. */
    if (orient_verify_peer(ORIENT_CONTROL_FD, parent, uid) != 0) {
#ifdef ORIENT_ISOLATION_TEST_WRONG_PEER
        _exit(11);
#else
        _exit(1);
#endif
    }
    unsigned char received[GENERATION_BYTES];
    if (transfer(ORIENT_CONTROL_FD, received, sizeof(received), 0) != 0 ||
        memcmp(received, nonce, sizeof(received)) != 0) {
#ifdef ORIENT_ISOLATION_TEST_WRONG_GENERATION
        _exit(12);
#else
        _exit(1);
#endif
    }
    unsigned char ready = 'R';
    if (transfer(ORIENT_CONTROL_FD, &ready, 1, 1) != 0) _exit(1);
    /* Deliberately not a model interface: one fixed synthetic byte only. */
    unsigned char q, a = 'A';
    if (transfer(ORIENT_CONTROL_FD, &q, 1, 0) != 0 || q != 'Q' ||
        transfer(ORIENT_CONTROL_FD, &a, 1, 1) != 0 ||
        close(ORIENT_CONTROL_FD) != 0) _exit(1);
    _exit(0);
}

int main(int argc, char **argv)
{
    (void)argv;
    if (argc != 1 || getuid() == 0 || getuid() != geteuid()) return 1;
    /* Trusted broker, not exposed to untrusted/model code. No network family
     * other than pathname AF_UNIX is ever opened by production bootstrap. */
    if (signal(SIGPIPE, SIG_IGN) == SIG_ERR) return 1;
    struct sigaction sa = { .sa_handler = deadline };
    if (sigemptyset(&sa.sa_mask) != 0 || sigaction(SIGALRM, &sa, NULL) != 0) return 1;
    /* Repeat SIGALRM after deadline so even the check-to-block race is
       interrupted. The worker does not inherit the broker's interval timer. */
    struct itimerval timer = {
        .it_interval = { .tv_usec = 100000 },
        .it_value = { .tv_sec = DEADLINE_SECONDS }
    };
    if (setitimer(ITIMER_REAL, &timer, NULL) != 0) return 1;
    umask(077);
    char dir[] = "/tmp/orient-01d1.XXXXXX";
    if (!mkdtemp(dir)) return 1;
    int listener = -1, client = -1, accepted = -1, result = 1, bound = 0;
    pid_t child = -1;
    struct sockaddr_un address = { .sun_family = AF_UNIX };
    struct stat identity, path_dir, path_socket;
    unsigned char nonce[GENERATION_BYTES];
    int len = snprintf(address.sun_path, sizeof(address.sun_path), "%s/endpoint", dir);
    if (len <= 0 || (size_t)len >= sizeof(address.sun_path) ||
        lstat(dir, &path_dir) != 0 || !S_ISDIR(path_dir.st_mode) ||
        path_dir.st_uid != getuid() || (path_dir.st_mode & 0777) != 0700 ||
        generation(nonce) != 0) goto end;
    listener = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (listener < 0 ||
        bind(listener, (struct sockaddr *)&address, sizeof(address)) != 0) goto end;
    bound = 1;
    if (chmod(address.sun_path, 0600) != 0 ||
        lstat(address.sun_path, &path_socket) != 0 ||
        !S_ISSOCK(path_socket.st_mode) || path_socket.st_uid != getuid() ||
        (path_socket.st_mode & 0777) != 0600 || listen(listener, 1) != 0) goto end;
    client = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (client < 0 || connect(client, (struct sockaddr *)&address, sizeof(address)) != 0)
        goto end;
    accepted = accept4(listener, NULL, NULL, SOCK_CLOEXEC);
    if (accepted < ORIENT_CONTROL_FD ||
        fstat(accepted, &identity) != 0 || !S_ISSOCK(identity.st_mode) ||
        orient_verify_peer(accepted, getpid(), getuid()) != 0 ||
        orient_verify_peer(client, getpid(), getuid()) != 0) goto end;
    /* No listening endpoint or pathname survives to the worker. A queued
     * stranger fails the credentials test; the one trusted connection stays. */
    if (unlink(address.sun_path) != 0) goto end;
    bound = 0;
    if (rmdir(dir) != 0) goto end;
    dir[0] = 0;
    if (close(listener) != 0) goto end;
    listener = -1;
    pid_t parent = getpid();
    uid_t uid = getuid();
    if (timed_out) goto end;
    child = fork();
    if (child == 0) worker(accepted, &identity, parent, uid, nonce);
    if (child < 0 || close(accepted) != 0) goto end;
    accepted = -1;
#ifdef ORIENT_ISOLATION_TEST_WRONG_GENERATION
    nonce[0] ^= 1;
#endif
    unsigned char byte = 0;
    if (transfer(client, nonce, sizeof(nonce), 1) != 0 ||
        transfer(client, &byte, 1, 0) != 0 || byte != 'R') goto end;
    /* READY is a control frame, not an answer. Neither side sends a
       synthetic request before this verified native readiness handshake. */
    char ready[] = "READY\n";
    if (transfer(STDOUT_FILENO, ready, sizeof(ready) - 1, 1) != 0 ||
        transfer(STDIN_FILENO, &byte, 1, 0) != 0 || byte != 'Q' ||
        transfer(client, &byte, 1, 1) != 0 ||
        transfer(client, &byte, 1, 0) != 0 || byte != 'A') goto end;
    int status;
    if (waitpid(child, &status, 0) != child) goto end;
    child = -1;
    if (!WIFEXITED(status) || WEXITSTATUS(status) != 0) goto end;
    char answer[] = "A\n";
    if (transfer(STDOUT_FILENO, answer, sizeof(answer) - 1, 1) != 0) goto end;
    result = 0;
end:
    if (child > 0) {
#if defined(ORIENT_ISOLATION_TEST_WRONG_PEER) || defined(ORIENT_ISOLATION_TEST_WRONG_GENERATION) || defined(ORIENT_ISOLATION_TEST_EARLY_CRASH) || defined(ORIENT_ISOLATION_TEST_FILTER_FAILURE)
        /* Test-only observation of the distinct, actually reached worker fault.
         * Deadline interrupts this wait if the expected exit fails to happen. */
        int observed;
        if (!timed_out && waitpid(child, &observed, 0) == child) {
            child = -1;
            if (WIFEXITED(observed)) result = WEXITSTATUS(observed);
        }
#endif
        if (child > 0) {
            kill(child, SIGKILL);
            while (waitpid(child, NULL, 0) < 0 && errno == EINTR) {}
        }
    }
#ifdef ORIENT_ISOLATION_TEST_TIMEOUT
    if (timed_out) result = 15;
#endif
    if (accepted >= 0) close(accepted);
    if (client >= 0) close(client);
    if (listener >= 0) close(listener);
    if (bound) unlink(address.sun_path);
    if (dir[0]) rmdir(dir);
    return result;
}
