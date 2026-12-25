#ifndef ORIENT_LINUX_SECCOMP_H
#define ORIENT_LINUX_SECCOMP_H

#include <sys/types.h>
#include <sys/stat.h>

#define ORIENT_CONTROL_FD 3

/* Call only inside the trusted native bootstrap, before any input/threads. */
int orient_prepare_worker_fd(int connected_fd, const struct stat *expected);
int orient_verify_peer(int fd, pid_t pid, uid_t uid);
int orient_install_seccomp(void);

#endif
