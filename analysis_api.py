"""Read-only, selected-process inspection with bounded child processes."""
import ipaddress
import json
import logging
import math
from pathlib import Path
import re
import subprocess
import sys
from threading import BoundedSemaphore
import time

from fastapi import APIRouter, HTTPException, Query
import psutil

from network_snapshot import MAX_SOCKETS, STATES

router = APIRouter(prefix="/api/processes")
ROOT = Path(__file__).resolve().parent
REGION_HELPER = ROOT / "native" / "libproc_regions_json"
NETWORK_HELPER = ROOT / "network_snapshot.py"
FD_HELPER = ROOT / "native" / "libproc_fds_json"
SYSCALL_HELPER = ROOT / "native" / "libproc_syscalls_json"
MAX_FDS = 4096
FD_TYPES = {0: "ATALK", 1: "VNODE", 2: "SOCKET", 3: "PSHM",
            4: "PSEM", 5: "KQUEUE", 6: "PIPE", 7: "FSEVENTS",
            9: "NETPOLICY", 10: "CHANNEL", 11: "NEXUS"}
MAX_REGIONS = 512
SLOTS = BoundedSemaphore(2)
MAX_HELPER_OUTPUT = 1024 * 1024
logger = logging.getLogger(__name__)

SHARE_MODES = {1: "COW", 2: "PRIVATE", 3: "EMPTY", 4: "SHARED", 5: "TRUESHARED",
               6: "PRIVATE_ALIASED", 7: "SHARED_ALIASED", 8: "LARGE_PAGE"}

REGION_COUNTERS = (
    "resident_pages", "swapped_out_pages", "dirty_pages",
    "private_resident_pages", "shared_resident_pages",
)
REGION_UINTS = ("protection", "max_protection", "user_tag", "share_mode", "flags", *REGION_COUNTERS)


def uint(value, bits=32):
    if type(value) is not int or not 0 <= value < 2**bits:
        raise ValueError("Invalid unsigned integer")
    return value


def address(value):
    if not isinstance(value, str) or not re.fullmatch(r"0x[0-9a-fA-F]{1,16}", value):
        raise ValueError("Invalid virtual address")
    return int(value, 16)


def size_bytes(value):
    if not isinstance(value, str) or not re.fullmatch(r"[0-9]{1,20}", value):
        raise ValueError("Invalid region size")
    size = int(value)
    if not 0 < size < 2**64:
        raise ValueError("Invalid region size")
    return size


def rwx(protection):
    return "".join(letter if protection & bit else "-" for bit, letter in ((1, "r"), (2, "w"), (4, "x")))


def parse_regions(data, *, cursor, limit):
    if address(data["cursor"]) != cursor:
        raise ValueError("Mismatched cursor")
    page_size = data["host_page_size"]
    if page_size is not None and not 0 < uint(page_size) <= 2**20:
        raise ValueError("Invalid host page size")
    source = data["regions"]
    if not isinstance(source, list) or len(source) > limit:
        raise ValueError("Invalid region list")
    reason = data["stop_reason"]
    if reason not in {"limit", "end_of_map", "map_changed", "access_restricted", "query_failed"}:
        raise ValueError("Invalid stop reason")
    regions = []
    previous_end = cursor
    totals = {}
    total_mapped = 0
    total_resident_pages = 0
    total_swapped_pages = 0
    for raw in source:
        start = address(raw["start"])
        size = size_bytes(raw["size_bytes"])
        end = start + size
        if start < previous_end or end >= 2**64:
            raise ValueError("Overlapping or overflowing VM range")
        item = {key: uint(raw[key]) for key in REGION_UINTS}
        protection = rwx(item["protection"])
        item.update(start=hex(start), end_exclusive=hex(end),
                    size_bytes=str(size), rwx=protection,
                    max_rwx=rwx(item["max_protection"]),
                    share_mode_name=SHARE_MODES.get(item["share_mode"], "UNKNOWN"))
        regions.append(item)
        previous_end = end
        total_mapped += size
        total_resident_pages += item["resident_pages"]
        total_swapped_pages += item["swapped_out_pages"]
        summary = totals.setdefault(protection, {"count": 0, "size": 0})
        summary["count"] += 1
        summary["size"] += size

    next_cursor = data["next_cursor"]
    if reason == "limit":
        if len(regions) != limit or address(next_cursor) != previous_end or previous_end <= cursor:
            raise ValueError("Invalid continuation cursor")
        next_cursor = hex(previous_end)
    elif next_cursor is not None:
        raise ValueError("Unexpected continuation cursor")
    if not regions and (reason != "end_of_map" or cursor == 0):
        raise ValueError("Invalid empty region page")

    return {
        "cursor": hex(cursor), "next_cursor": next_cursor, "stop_reason": reason,
        "host_page_size": page_size, "regions": regions, "region_count": len(regions),
        "mapped_bytes": str(total_mapped), "resident_pages_sum": total_resident_pages,
        "swapped_out_pages_sum": total_swapped_pages,
        "permissions": [{"rwx": key, "region_count": item["count"], "mapped_bytes": str(item["size"])}
                        for key, item in sorted(totals.items())],
    }


def parse_endpoint(value, family):
    if value is None:
        return None
    if not isinstance(value, dict) or not isinstance(value["address"], str) or len(value["address"]) > 128:
        raise ValueError("Invalid socket address")
    addr = ipaddress.ip_address(value["address"])
    if addr.version != (4 if family == "IPv4" else 6):
        raise ValueError("Invalid address family")
    port = uint(value["port"], 16)
    return {"address": str(addr), "port": port}


def parse_sockets(data):
    source = data["sockets"]
    enumerated = uint(data["enumerated_count"])
    partial = data["possibly_truncated"]
    if (not isinstance(source, list) or len(source) > MAX_SOCKETS or len(source) > enumerated
            or type(partial) is not bool or (len(source) < enumerated and not partial)):
        raise ValueError("Invalid socket list")
    sockets = []
    for raw in source:
        family, protocol, state = raw["family"], raw["protocol"], raw["state"]
        if (family not in {"IPv4", "IPv6"} or protocol not in {"TCP", "UDP"}
                or state not in STATES | {"UNKNOWN"} or (protocol == "UDP" and state != "NONE")):
            raise ValueError("Invalid socket record")
        fd = raw["fd"]
        if fd is not None:
            fd = uint(fd, 31)
        sockets.append({"family": family, "protocol": protocol, "state": state, "fd": fd,
                        "local": parse_endpoint(raw["local"], family),
                        "remote": parse_endpoint(raw["remote"], family)})
    return {
        "enumerated_count": enumerated, "socket_count": len(sockets), "sockets": sockets,
        "possibly_truncated": partial, "traffic_bytes_available": False,
        "tcp_count": sum(s["protocol"] == "TCP" for s in sockets),
        "udp_count": sum(s["protocol"] == "UDP" for s in sockets),
        "listening_count": sum(s["state"] == "LISTEN" for s in sockets),
        "established_count": sum(s["state"] == "ESTABLISHED" for s in sockets),
    }


def parse_fds(data):
    rows = data["descriptors"]
    partial = data["possibly_truncated"]
    if (not isinstance(rows, list) or len(rows) > MAX_FDS or
            type(partial) is not bool or partial != (len(rows) == MAX_FDS)):
        raise ValueError("Invalid FD snapshot")
    seen = set()
    descriptors = []
    counts = {}
    for raw in rows:
        fd = uint(raw["fd"], 31)
        code = uint(raw["type_code"])
        if fd in seen:
            raise ValueError("Duplicate FD")
        seen.add(fd)
        kind = FD_TYPES.get(code, "UNKNOWN")
        counts[kind] = counts.get(kind, 0) + 1
        descriptors.append({"fd": fd, "type_code": code, "kind": kind,
                            "standard_slot": {0: "stdin", 1: "stdout", 2: "stderr"}.get(fd)})
    return {"descriptors": sorted(descriptors, key=lambda row: row["fd"]),
            "observed_count": len(descriptors),
            "fd_count": None if partial else len(descriptors),
            "possibly_truncated": partial, "limit": MAX_FDS,
            "type_counts": counts}


def parse_syscalls(data):
    return {"mach_calls": uint(data["mach_calls"]),
            "unix_calls": uint(data["unix_calls"]), "counter_bits": 32}


def run_helper(arguments):
    if not SLOTS.acquire(blocking=False):
        raise HTTPException(503, "Analysis helper busy")
    try:
        result = subprocess.run(arguments, capture_output=True, text=True, timeout=5, check=False)
    except subprocess.TimeoutExpired:
        raise HTTPException(504, "Analysis helper timed out")
    except OSError:
        raise HTTPException(503, "Analysis helper unavailable")
    finally:
        SLOTS.release()
    if result.returncode == 3:
        raise HTTPException(403, "macOS access restricted")
    if result.returncode == 4:
        raise HTTPException(404, "Process not found")
    if result.returncode != 0:
        logger.warning("Analysis helper failed with code %s", result.returncode)
        raise HTTPException(502, "Analysis query failed")
    if len(result.stdout) > MAX_HELPER_OUTPUT:
        raise HTTPException(502, "Analysis output too large")
    return json.loads(result.stdout)


def inspect_selected(pid, expected, arguments, parse, *, include_name=True, include_monotonic=False):
    if not 0 < pid <= 2**31 - 1 or not math.isfinite(expected) or expected <= 0:
        raise HTTPException(400, "Invalid process identity")
    try:
        process = psutil.Process(pid)
        created = process.create_time()
        if created != expected:
            raise HTTPException(409, "Process identity changed")
        name = {"name": process.name()} if include_name else {}
        started = time.time()
        mono = time.monotonic()
        data = run_helper(arguments)
        sampled_ms = (mono + time.monotonic()) * 500
        if type(data["pid"]) is not int or data["pid"] != pid:
            raise ValueError("Helper PID mismatch")
        if psutil.Process(pid).create_time() != created:
            raise HTTPException(409, "Process identity changed")
        parsed = parse(data)
        timing = {"sample_monotonic_ms": sampled_ms} if include_monotonic else {}
        return {"pid": pid, **name, "create_time": created, "sampled_at": started, **timing, **parsed}
    except (psutil.NoSuchProcess, psutil.ZombieProcess):
        raise HTTPException(404, "Process not found")
    except psutil.AccessDenied:
        raise HTTPException(403, "macOS access restricted")
    except (ValueError, TypeError, KeyError, OverflowError):
        raise HTTPException(502, "Invalid analysis output")


@router.get("/{pid}/regions")
def memory_regions(pid: int, create_time: float = Query(gt=0),
                   cursor: str = Query(default="0x0", pattern=r"^0x[0-9a-fA-F]{1,16}$"),
                   limit: int = Query(default=128, ge=1, le=MAX_REGIONS)):
    start = address(cursor)
    return inspect_selected(pid, create_time,
                            [str(REGION_HELPER), str(pid), hex(start), str(limit)],
                            lambda data: parse_regions(data, cursor=start, limit=limit))


@router.get("/{pid}/network")
def network_connections(pid: int, create_time: float = Query(gt=0)):
    return inspect_selected(pid, create_time, [sys.executable, str(NETWORK_HELPER), str(pid)], parse_sockets)


@router.get("/{pid}/fds")
def file_descriptors(pid: int, create_time: float = Query(gt=0)):
    return inspect_selected(pid, create_time, [str(FD_HELPER), str(pid)], parse_fds,
                            include_name=False)


@router.get("/{pid}/syscalls")
def system_calls(pid: int, create_time: float = Query(gt=0)):
    return inspect_selected(pid, create_time, [str(SYSCALL_HELPER), str(pid)],
                            parse_syscalls, include_name=False, include_monotonic=True)


@router.get("/{pid}/growth")
def process_growth(pid: int, create_time: float = Query(gt=0)):
    """One bounded metadata-only observation, with independent metric timestamps."""
    if not 0 < pid <= 2**31 - 1 or not math.isfinite(create_time) or create_time <= 0:
        raise HTTPException(400, "Invalid process identity")
    try:
        process = psutil.Process(pid)
        if process.create_time() != create_time:
            raise HTTPException(409, "Process identity changed")
        wall = time.time()
        start = time.monotonic()
        memory = process.memory_info()
        rss_time = (start + time.monotonic()) * 500
        rss = uint(memory.rss, 53)
        vms = uint(memory.vms, 53)
        fd_count, fd_time, fd_status = None, None, "unavailable"
        try:
            start = time.monotonic()
            data = run_helper([str(FD_HELPER), str(pid)])
            observed = (start + time.monotonic()) * 500
            if type(data["pid"]) is not int or data["pid"] != pid:
                raise ValueError("Helper PID mismatch")
            fds = parse_fds(data)
            if fds["possibly_truncated"]:
                fd_status = "truncated"
            else:
                fd_count, fd_time, fd_status = fds["fd_count"], observed, "ok"
        except HTTPException as error:
            if error.status_code == 404:
                raise
            fd_status = {403: "restricted", 503: "unavailable", 504: "timeout"}.get(
                error.status_code, "failed")
        except (ValueError, TypeError, KeyError, OverflowError):
            fd_status = "failed"
        if psutil.Process(pid).create_time() != create_time:
            raise HTTPException(409, "Process identity changed")
        return {"pid": pid, "create_time": create_time, "sampled_at": wall,
                "rss_bytes": rss, "vms_bytes": vms, "rss_monotonic_ms": rss_time,
                "fd_count": fd_count, "fd_monotonic_ms": fd_time, "fd_status": fd_status}
    except (psutil.NoSuchProcess, psutil.ZombieProcess):
        raise HTTPException(404, "Process not found")
    except psutil.AccessDenied:
        raise HTTPException(403, "OS access restricted")
    except (ValueError, TypeError, KeyError, OverflowError):
        raise HTTPException(502, "Invalid growth observation")


@router.get("/{pid}/review-network")
def review_network_snapshot(pid: int, create_time: float = Query(gt=0)):
    from security_review import review_network

    return inspect_selected(
        pid, create_time, [sys.executable, str(NETWORK_HELPER), str(pid)],
        lambda data: review_network(parse_sockets(data)),
        include_name=False, include_monotonic=True,
    )
