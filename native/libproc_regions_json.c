/*
 * Read virtual memory region metadata only. No task_for_pid, memory reads,
 * pathname lookups, privilege changes, or memory writes.
 */
#include <errno.h>
#include <inttypes.h>
#include <limits.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <libproc.h>
#include <sys/proc_info.h>

#define MAX_REGIONS 512

static bool parse_number(const char *text, int base, uint64_t *value) {
    if (!text || !*text || *text == '-' || *text == '+') return false;
    if (base == 16 && !(text[0] == '0' && text[1] == 'x')) return false;
    char *end = NULL;
    errno = 0;
    unsigned long long v = strtoull(text, &end, base);
    if (errno != 0 || end == text || *end != '\0') return false;
    *value = (uint64_t)v;
    return true;
}

int main(int argc, char **argv) {
    uint64_t raw_pid, initial, limit;
    if (argc != 4 || !parse_number(argv[1], 10, &raw_pid) ||
        raw_pid == 0 || raw_pid > INT_MAX ||
        !parse_number(argv[2], 16, &initial) ||
        !parse_number(argv[3], 10, &limit) || limit == 0 || limit > MAX_REGIONS) {
        fprintf(stderr, "Usage: libproc_regions_json PID 0xADDRESS LIMIT\n");
        return 2;
    }
    int pid = (int)raw_pid;
    uint64_t cursor = initial;
    uint64_t count = 0;
    const char *reason = "limit";
    long host_page_size = sysconf(_SC_PAGESIZE);

    printf("{\"pid\":%d,\"cursor\":\"0x%" PRIx64 "\",\"host_page_size\":", pid, initial);
    if (host_page_size > 0) printf("%ld", host_page_size);
    else printf("null");
    printf(",\"regions\":[");

    while (count < limit) {
        struct proc_regioninfo info;
        memset(&info, 0, sizeof(info));
        errno = 0;
        int result = proc_pidinfo(pid, PROC_PIDREGIONINFO, cursor, &info, (int)sizeof(info));
        if (result != (int)sizeof(info)) {
            int error = errno;
            if (result <= 0 && error == EINVAL && (count > 0 || initial != 0)) {
                reason = "end_of_map";
                break;
            }
            if (count == 0) {
                if (error == EPERM || error == EACCES) return 3;
                if (error == ESRCH) return 4;
                return 1;
            }
            reason = (error == EPERM || error == EACCES) ? "access_restricted" : "query_failed";
            break;
        }
        uint64_t start = info.pri_address;
        uint64_t size = info.pri_size;
        /* A changing map can produce overlapping/invalid ranges. Never loop or
           pretend the partial scan is an atomic snapshot. */
        if (size == 0 || start < cursor || size > UINT64_MAX - start) {
            if (count == 0) return 1;
            reason = "map_changed";
            break;
        }

        if (count) printf(",");
        printf("{\"start\":\"0x%" PRIx64 "\",\"size_bytes\":\"%" PRIu64 "\""
               ",\"protection\":%" PRIu32 ",\"max_protection\":%" PRIu32
               ",\"user_tag\":%" PRIu32 ",\"share_mode\":%" PRIu32
               ",\"flags\":%" PRIu32 ",\"resident_pages\":%" PRIu32
               ",\"swapped_out_pages\":%" PRIu32 ",\"dirty_pages\":%" PRIu32
               ",\"private_resident_pages\":%" PRIu32 ",\"shared_resident_pages\":%" PRIu32 "}",
               start, size, info.pri_protection, info.pri_max_protection,
               info.pri_user_tag, info.pri_share_mode, info.pri_flags,
               info.pri_pages_resident, info.pri_pages_swapped_out, info.pri_pages_dirtied,
               info.pri_private_pages_resident, info.pri_shared_pages_resident);
        count++;
        cursor = start + size;
    }

    printf("],\"stop_reason\":\"%s\",\"next_cursor\":", reason);
    if (strcmp(reason, "limit") == 0) printf("\"0x%" PRIx64 "\"", cursor);
    else printf("null");
    printf("}\n");
    return 0;
}
