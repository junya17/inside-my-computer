"""Single-writer, bounded, in-memory metric snapshots.

API handlers only read snapshots. No API request can advance a delta counter.
An optional callback publishes successful snapshots to the history queue.
"""
from dataclasses import dataclass
import logging
from threading import Event, Lock, Thread
import time
from typing import Any, Callable

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class Snapshot:
    data: Any
    sampled_at: float  # UNIX seconds for presentation
    monotonic: float   # seconds for elapsed-time calculations


class SnapshotUnavailable(Exception):
    """No recent successful sample is available."""


class Sampler:
    def __init__(self, collectors: dict[str, tuple[float, Callable[[], Any]]],
                 *, clock=time.monotonic, wall_clock=time.time, on_snapshot=None):
        self._collectors = collectors
        self._on_snapshot = on_snapshot
        self._clock = clock
        self._wall_clock = wall_clock
        self._snapshots: dict[str, Snapshot] = {}
        self._failed: set[str] = set()
        self._lock = Lock()
        self._stop = Event()
        self._thread: Thread | None = None

    def collect(self, name: str) -> None:
        """Called by the sole worker; exposed separately for deterministic tests."""
        _, collector = self._collectors[name]
        started = self._clock()
        wall_started = self._wall_clock()
        try:
            data = collector()
        except Exception:
            logger.exception("Sampler failed: %s", name)
            with self._lock:
                self._failed.add(name)
            return
        elapsed = max(0, self._clock() - started)
        snapshot = Snapshot(data, wall_started + elapsed / 2, started + elapsed / 2)
        with self._lock:
            self._snapshots[name] = snapshot
            self._failed.discard(name)
        if self._on_snapshot is not None:
            try:
                self._on_snapshot(name, snapshot)
            except Exception:
                logger.exception("Snapshot subscriber failed; live monitoring continues")

    def latest(self, name: str, *, max_age: float) -> Snapshot:
        with self._lock:
            snapshot = self._snapshots.get(name)
            if (name in self._failed or snapshot is None
                    or self._clock() - snapshot.monotonic > max_age):
                raise SnapshotUnavailable(name)
            return snapshot

    def _run(self) -> None:
        due = {name: self._clock() for name in self._collectors}
        while not self._stop.is_set():
            for name, (interval, _) in self._collectors.items():
                if self._stop.is_set():
                    return
                if self._clock() >= due[name]:
                    self.collect(name)
                    # Skip missed ticks rather than burst/catch up after a slow sample.
                    next_tick = due[name] + interval
                    finished = self._clock()
                    due[name] = next_tick if next_tick > finished else finished + interval
            wait = max(0, min(due.values()) - self._clock())
            self._stop.wait(wait)

    def start(self) -> None:
        if self._thread is not None:
            raise RuntimeError("Sampler already started")
        self._thread = Thread(target=self._run, name="imc-sampler", daemon=True)
        self._thread.start()

    def stop(self, timeout: float = 8) -> None:
        self._stop.set()
        if self._thread is not None:
            self._thread.join(timeout)
            if self._thread.is_alive():
                logger.warning("Sampler did not stop within %.1fs", timeout)
