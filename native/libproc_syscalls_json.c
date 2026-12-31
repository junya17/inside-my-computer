/* Aggregate task counters only. No tracing, task ports or syscall arguments. */
#include <errno.h>
#include <inttypes.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <libproc.h>
#include <sys/proc_info.h>

int main(int argc, char **argv) {
    if (argc != 2 || !argv[1][0]) return 2;
    for (const char *p = argv[1]; *p; ++p)
        if (*p < '0' || *p > '9') return 2;
    char *end = NULL;
    errno = 0;
    long pid = strtol(argv[1], &end, 10);
    if (errno || *end || pid <= 0 || pid > INT_MAX) return 2;
    struct proc_taskinfo info = {0};
    errno = 0;
    int bytes = proc_pidinfo((int)pid, PROC_PIDTASKINFO, 0, &info, (int)sizeof(info));
    int error = errno;
    if (bytes != (int)sizeof(info)) {
        if (error == EPERM || error == EACCES) return 3;
        if (error == ESRCH) return 4;
        return 1;
    }
    /* OS ABI uses int32_t; preserve counter bits as unsigned, not negative counts. */
    printf("{\"pid\":%ld,\"mach_calls\":%" PRIu32 ",\"unix_calls\":%" PRIu32 "}\n",
           pid, (uint32_t)info.pti_syscalls_mach, (uint32_t)info.pti_syscalls_unix);
    return 0;
}
