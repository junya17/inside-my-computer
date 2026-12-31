/* List FD numbers and kernel type codes only. Never call proc_pidfdinfo,
 * open target descriptors, read paths, or access their contents. */
#include <errno.h>
#include <inttypes.h>
#include <limits.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <libproc.h>
#include <sys/proc_info.h>

#define MAX_FDS 4096

int main(int argc, char **argv) {
    if (argc != 2 || !argv[1][0]) return 2;
    for (const char *p = argv[1]; *p; ++p)
        if (*p < '0' || *p > '9') return 2;
    char *end = NULL;
    errno = 0;
    long pid = strtol(argv[1], &end, 10);
    if (errno || *end || pid <= 0 || pid > INT_MAX) return 2;

    struct proc_fdinfo *fds = calloc(MAX_FDS, sizeof(*fds));
    if (!fds) return 1;
    int capacity = (int)(MAX_FDS * sizeof(*fds));
    errno = 0;
    int bytes = proc_pidinfo((int)pid, PROC_PIDLISTFDS, 0, fds, capacity);
    int error = errno;
    if (bytes < 0 || (bytes == 0 && error != 0) ||
        bytes > capacity || bytes % (int)sizeof(*fds) != 0) {
        free(fds);
        if (error == EPERM || error == EACCES) return 3;
        if (error == ESRCH) return 4;
        return 1;
    }
    int count = bytes / (int)sizeof(*fds);
    printf("{\"pid\":%ld,\"possibly_truncated\":%s,\"descriptors\":[",
           pid, count == MAX_FDS ? "true" : "false");
    for (int i = 0; i < count; ++i) {
        printf("%s{\"fd\":%" PRId32 ",\"type_code\":%" PRIu32 "}",
               i ? "," : "", fds[i].proc_fd, fds[i].proc_fdtype);
    }
    printf("]}\n");
    free(fds);
    return 0;
}
