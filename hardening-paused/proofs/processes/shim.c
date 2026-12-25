#define _GNU_SOURCE
#include <sys/vfs.h>
#include <sys/syscall.h>
#include <unistd.h>
#include <linux/magic.h>
int fstatfs(int fd, struct statfs *b) { long r = syscall(SYS_fstatfs, fd, b); if (!r) b->f_type = CGROUP2_SUPER_MAGIC; return (int)r; }
