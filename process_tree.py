"""Bounded, read-only process inventory and observed lifecycle differences.

Only the sampler worker calls collect(). No command-line, path or environment fields,
process actions, or disk persistence. PID listings and metadata are non-atomic.
"""
from collections import deque
import math
import time

import psutil

TREE_INTERVAL = 3.0
MAX_PIDS = 8192
MAX_EVENTS = 500
MAX_NAME = 256
UNAVAILABLE = (psutil.NoSuchProcess, psutil.AccessDenied, psutil.ZombieProcess)


def observe_process(pid):
    """Keep a PID-only row when identity is unavailable or changes mid-read."""
    unknown = {"pid": pid, "ppid": None, "name": None, "create_time": None}
    try:
        proc = psutil.Process(pid)
        created = proc.create_time()
        if not math.isfinite(created) or created < 0:
            return unknown
        try:
            name = proc.name()[:MAX_NAME] or None
        except UNAVAILABLE:
            name = None
        try:
            ppid = proc.ppid()
            if ppid < 0:
                ppid = None
        except UNAVAILABLE:
            ppid = None
        if psutil.Process(pid).create_time() != created:
            return unknown
        return {"pid": pid, "ppid": ppid, "name": name, "create_time": created}
    except UNAVAILABLE:
        return unknown


def scan_processes():
    # Never silently truncate the inventory: that would manufacture exits.
    pids = sorted(set(psutil.pids()))
    if not pids or len(pids) > MAX_PIDS:
        raise RuntimeError("Empty or oversized process inventory")
    return [observe_process(pid) for pid in pids]


class ProcessTracker:
    def __init__(self, *, scan=scan_processes, wall_clock=time.time,
                 clock=time.monotonic, event_limit=MAX_EVENTS):
        if not 0 < event_limit <= MAX_EVENTS:
            raise ValueError("Invalid event limit")
        self._scan = scan
        self._wall_clock = wall_clock
        self._clock = clock
        self._previous = None
        self._previous_time = None
        self._previous_mono = None
        # Keep last verified identity across temporary permission/race gaps.
        self._known = {}
        self._events = deque(maxlen=event_limit)
        self._sequence = 0
        self._counts = {"appeared": 0, "disappeared": 0, "replaced": 0}

    def collect(self):
        started = self._clock()
        rows = self._scan()
        now = self._wall_clock()
        mono = self._clock()
        current = {row["pid"]: row for row in rows}
        if len(current) != len(rows) or len(current) > MAX_PIDS:
            raise RuntimeError("Invalid process inventory")
        # No state changes on a failed/incomplete inventory.
        pending = []

        def event(kind, row, after, after_mono, previous=None):
            pending.append({
                "kind": kind, "pid": row["pid"], "name": row["name"],
                "create_time": row["create_time"],
                "observed_at": now, "previous_observation_at": after,
                "observation_gap_seconds": max(0, mono - after_mono),
                "previous_name": previous["name"] if previous else None,
                "previous_create_time": previous["create_time"] if previous else None,
            })

        known = {}
        if self._previous is not None:
            for pid in sorted(self._previous.keys() - current.keys()):
                # The PID was present in the previous listing, not necessarily
                # the same identity as an older readable metadata observation.
                event("disappeared", self._previous[pid], self._previous_time, self._previous_mono)
            for pid in sorted(current.keys() - self._previous.keys()):
                event("appeared", current[pid], self._previous_time, self._previous_mono)
        for pid, row in current.items():
            old = self._known.get(pid)
            if row["create_time"] is None:
                if old is not None:
                    known[pid] = old
                continue
            if old is not None and old[0]["create_time"] != row["create_time"]:
                event("replaced", row, old[1], old[2], old[0])
            known[pid] = (row, now, mono)

        for item in pending:
            self._sequence += 1
            self._counts[item["kind"]] += 1
            self._events.append({**item, "sequence": self._sequence})

        gap = None if self._previous_mono is None else max(0, mono - self._previous_mono)
        self._previous = current
        self._previous_time = now
        self._previous_mono = mono
        self._known = known
        return {
            "processes": rows, "process_count": len(rows),
            "unknown_identity_count": sum(row["create_time"] is None for row in rows),
            "partial_metadata_count": sum(row["create_time"] is not None and
                                          (row["name"] is None or row["ppid"] is None)
                                          for row in rows),
            "observed_at": now, "scan_duration_seconds": max(0, mono - started),
            "previous_gap_seconds": gap, "target_interval_seconds": TREE_INTERVAL,
            "events": list(reversed(self._events)), "event_limit": self._events.maxlen,
            "dropped_events": self._sequence - len(self._events),
            "event_counts": dict(self._counts),
        }
