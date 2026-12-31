"""Local, bounded persistence for aggregate system telemetry.

The sampler only submits records to a bounded queue. SQLite work is isolated in
a writer thread; HTTP readers open independent read-only connections.
"""
from __future__ import annotations

from contextlib import closing
from dataclasses import dataclass, field
import logging
import math
import os
from pathlib import Path
import queue
import sqlite3
import stat
import sys
from threading import BoundedSemaphore, Event, Lock, Thread
import time
import uuid

from sampler import Snapshot

logger = logging.getLogger(__name__)

FIELDS = (
    "cpu", "memory", "swap_percent", "disk_read_speed", "disk_write_speed",
    "network_download_speed", "network_upload_speed", "swap_in_speed", "swap_out_speed",
)
PERCENT_FIELDS = {"cpu", "memory", "swap_percent"}
PRESSURES = {"NORMAL", "WARN", "CRITICAL", "UNKNOWN"}
MAX_RANGE_SECONDS = 30 * 86400
MAX_POINTS = 720
SCHEMA_VERSION = 1
QUEUE_SIZE = 32
RETRY_INTERVAL = 5


def default_directory() -> Path:
    if sys.platform == "darwin":
        return Path.home() / "Library" / "Application Support" / "Inside My Computer"
    return Path.home() / ".local" / "share" / "inside-my-computer"


@dataclass(frozen=True)
class HistoryConfig:
    enabled: bool = True
    directory: Path = field(default_factory=default_directory)
    interval_seconds: int = 5
    retention_days: int = 7
    max_rows: int = 150_000

    @classmethod
    def from_env(cls):
        enabled = os.environ.get("IMC_HISTORY_ENABLED", "1")
        if enabled not in {"0", "1"}:
            raise ValueError("IMC_HISTORY_ENABLED must be 0 or 1")

        def bounded(name, default, minimum, maximum):
            raw = os.environ.get(name, str(default))
            value = int(raw)
            if not minimum <= value <= maximum:
                raise ValueError(f"{name} must be between {minimum} and {maximum}")
            return value

        directory = Path(os.environ.get("IMC_HISTORY_DIR", str(default_directory()))).expanduser()
        return cls(
            enabled=enabled == "1", directory=Path(os.path.abspath(directory)),
            interval_seconds=bounded("IMC_HISTORY_INTERVAL", 5, 1, 300),
            retention_days=bounded("IMC_HISTORY_RETENTION_DAYS", 7, 1, 30),
            max_rows=bounded("IMC_HISTORY_MAX_ROWS", 150_000, 100, 500_000),
        )


class HistoryUnavailable(Exception):
    """History is disabled, not initialized, or temporarily unavailable."""


def valid_metric(key, value):
    # Null means not observed, distinct from a measured zero.
    if type(value) not in (int, float) or not math.isfinite(value) or value < 0:
        return None
    if key in PERCENT_FIELDS and value > 100:
        return None
    return float(value)


@dataclass(frozen=True)
class Record:
    session_id: str
    sampled_at: float
    monotonic: float
    metrics: tuple
    memory_pressure: str

    @classmethod
    def from_snapshot(cls, session_id, snapshot):
        if not math.isfinite(snapshot.sampled_at) or not math.isfinite(snapshot.monotonic):
            raise ValueError("Invalid timestamp")
        metrics = tuple(valid_metric(key, snapshot.data.get(key)) for key in FIELDS)
        pressure = snapshot.data.get("memory_pressure")
        return cls(session_id, snapshot.sampled_at, snapshot.monotonic, metrics,
                   pressure if pressure in PRESSURES else "UNKNOWN")


class HistoryStore:
    def __init__(self, config: HistoryConfig):
        self.config = config
        self.path = config.directory / "history.sqlite3"

    @staticmethod
    def _private(info, *, directory=False):
        expected = stat.S_ISDIR if directory else stat.S_ISREG
        if (not expected(info.st_mode) or info.st_uid != os.getuid()
                or stat.S_IMODE(info.st_mode) & 0o077):
            raise PermissionError("History requires a private, user-owned directory and database")

    def _secure_path(self):
        self.config.directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        self._private(self.config.directory.lstat(), directory=True)
        # Exclusive creation never truncates an existing database. Refuse links
        # and publicly readable files rather than changing user permissions.
        try:
            fd = os.open(self.path, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
        except FileExistsError:
            pass
        else:
            os.close(fd)
        self._private(self.path.lstat())
        for suffix in ("-wal", "-shm"):
            sidecar = Path(str(self.path) + suffix)
            try:
                self._private(sidecar.lstat())
            except FileNotFoundError:
                pass

    def _connect(self, *, read_only=False):
        uri = self.path.absolute().as_uri() + ("?mode=ro" if read_only else "?mode=rw")
        conn = sqlite3.connect(uri, uri=True, timeout=2)
        conn.row_factory = sqlite3.Row
        if not read_only:
            conn.execute("PRAGMA synchronous=FULL")
        return conn

    def initialize(self, now=None):
        self._secure_path()
        with closing(self._connect()) as conn:
            version = conn.execute("PRAGMA user_version").fetchone()[0]
            if version not in (0, SCHEMA_VERSION):
                raise ValueError("Unsupported history database schema")
            if version == 0:
                existing = conn.execute(
                    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'"
                ).fetchone()
                if existing is not None:
                    raise ValueError("Not an Inside My Computer history database")
            mode = conn.execute("PRAGMA journal_mode=WAL").fetchone()[0]
            if mode.lower() != "wal":
                raise RuntimeError("WAL unavailable")
            with conn:
                conn.execute("BEGIN IMMEDIATE")
                # The columns are chosen from constant code, never API input.
                columns = ", ".join(f"{key} REAL" for key in FIELDS)
                conn.execute(f"""CREATE TABLE IF NOT EXISTS system_samples (
                    id INTEGER PRIMARY KEY,
                    session_id TEXT NOT NULL,
                    sampled_at REAL NOT NULL,
                    monotonic REAL NOT NULL,
                    {columns},
                    memory_pressure TEXT NOT NULL,
                    UNIQUE(session_id, monotonic)
                )""")
                conn.execute("CREATE INDEX IF NOT EXISTS system_samples_time ON system_samples(sampled_at, id)")
                conn.execute(f"PRAGMA user_version={SCHEMA_VERSION}")
                self._prune(conn, time.time() if now is None else now)

    def _prune(self, conn, now):
        cutoff = now - self.config.retention_days * 86400
        conn.execute("DELETE FROM system_samples WHERE sampled_at < ?", (cutoff,))
        # Exact row cap after each commit. Delete using the timestamp index.
        count = conn.execute("SELECT COUNT(*) FROM system_samples").fetchone()[0]
        excess = count - self.config.max_rows
        if excess > 0:
            conn.execute("""DELETE FROM system_samples WHERE id IN (
                SELECT id FROM system_samples ORDER BY sampled_at, id LIMIT ?
            )""", (excess,))

    def write(self, records, *, now=None):
        if not records:
            return 0
        values = [(r.session_id, r.sampled_at, r.monotonic, *r.metrics, r.memory_pressure)
                  for r in records]
        fields = ", ".join(("session_id", "sampled_at", "monotonic", *FIELDS, "memory_pressure"))
        marks = ", ".join("?" for _ in values[0])
        with closing(self._connect()) as conn, conn:
            cursor = conn.executemany(
                f"INSERT OR IGNORE INTO system_samples ({fields}) VALUES ({marks})", values)
            inserted = cursor.rowcount
            self._prune(conn, time.time() if now is None else now)
        return inserted

    def stats(self):
        with closing(self._connect(read_only=True)) as conn:
            row = conn.execute("""SELECT COUNT(*) AS record_count,
                MIN(sampled_at) AS oldest_at, MAX(sampled_at) AS newest_at
                FROM system_samples""").fetchone()
            return dict(row)

    def window(self, *, start, end, max_points, min_bucket_seconds=1):
        if (not math.isfinite(start) or not math.isfinite(end)
                or not 0 < end - start <= MAX_RANGE_SECONDS
                or not 1 <= max_points <= MAX_POINTS
                or not 1 <= min_bucket_seconds <= 300):
            raise ValueError("Invalid history range")
        bucket_seconds = max(min_bucket_seconds, math.ceil((end - start) / max_points))
        bucket_count = math.ceil((end - start) / bucket_seconds)
        averages = ", ".join(f"ROUND(AVG({key}), 3) AS {key}" for key in FIELDS)
        with closing(self._connect(read_only=True)) as conn:
            rows = conn.execute(f"""SELECT
                CAST((sampled_at - ?) / ? AS INTEGER) AS bucket,
                COUNT(*) AS sample_count, MIN(sampled_at) AS first_sampled_at,
                MAX(sampled_at) AS last_sampled_at,
                {averages}, MAX(cpu) AS cpu_peak, MAX(memory) AS memory_peak,
                MAX(CASE memory_pressure WHEN 'CRITICAL' THEN 3 WHEN 'WARN' THEN 2
                    WHEN 'NORMAL' THEN 1 ELSE 0 END) AS pressure_rank
                FROM system_samples
                WHERE sampled_at >= ? AND sampled_at < ?
                GROUP BY bucket ORDER BY bucket
            """, (start, bucket_seconds, start, end)).fetchall()
        by_bucket = {row["bucket"]: dict(row) for row in rows}
        points = []
        for bucket in range(bucket_count):
            a = start + bucket * bucket_seconds
            b = min(end, a + bucket_seconds)
            measured = by_bucket.get(bucket)
            point = {
                "start": a, "end": b, "timestamp": (a + b) / 2,
                "sample_count": 0, "first_sampled_at": None, "last_sampled_at": None,
                **dict.fromkeys((*FIELDS, "cpu_peak", "memory_peak")),
                "memory_pressure": "UNKNOWN",
            }
            if measured is not None:
                measured.pop("bucket")
                rank = measured.pop("pressure_rank")
                point.update(measured)
                point["memory_pressure"] = ["UNKNOWN", "NORMAL", "WARN", "CRITICAL"][rank]
            points.append(point)
        return {"start": start, "end": end, "bucket_seconds": bucket_seconds,
                "points": points, "aggregation": "mean", "sample_count": sum(p["sample_count"] for p in points)}


class HistoryRecorder:
    """Non-blocking bounded queue plus a recoverable background SQLite writer."""

    def __init__(self, config: HistoryConfig, *, configuration_error=None, store=None):
        self.config = config
        self.store = store or HistoryStore(config)
        self.session_id = uuid.uuid4().hex
        self._queue = queue.Queue(maxsize=QUEUE_SIZE)
        self._stop = Event()
        self._lock = Lock()
        self._read_slots = BoundedSemaphore(2)
        self._thread = None
        self._last_submitted = None  # touched only by the sampler thread
        self._ready = False
        self._state = "disabled" if not config.enabled else "starting"
        self._error = configuration_error
        if configuration_error:
            self._state = "error"
        self._dropped = 0
        self._last_saved_at = None

    def start(self):
        if self.config.enabled:
            self._thread = Thread(target=self._run, name="imc-history", daemon=True)
            self._thread.start()

    def submit(self, name: str, snapshot: Snapshot):
        if name != "system" or not self.config.enabled or self._stop.is_set():
            return
        previous = self._last_submitted
        if previous is not None and snapshot.monotonic - previous < self.config.interval_seconds:
            return
        self._last_submitted = snapshot.monotonic
        try:
            record = Record.from_snapshot(self.session_id, snapshot)
            self._queue.put_nowait(record)
        except (queue.Full, ValueError, TypeError, OverflowError):
            with self._lock:
                self._dropped += 1

    def _run(self):
        needs_init = True
        retry_after = 0.0
        while not self._stop.is_set() or not self._queue.empty():
            now = time.monotonic()
            if needs_init and now >= retry_after:
                try:
                    self.store.initialize()
                    needs_init = False
                    with self._lock:
                        self._ready = True
                        self._state, self._error = "recording", None
                except Exception:
                    logger.exception("History initialization failed")
                    retry_after = now + RETRY_INTERVAL
                    with self._lock:
                        self._state, self._error = "error", "History storage unavailable"
            try:
                record = self._queue.get(timeout=0.25)
            except queue.Empty:
                continue
            batch = [record]
            while len(batch) < QUEUE_SIZE:
                try:
                    batch.append(self._queue.get_nowait())
                except queue.Empty:
                    break
            if needs_init:
                with self._lock:
                    self._dropped += len(batch)
                continue
            try:
                self.store.write(batch)
                with self._lock:
                    self._last_saved_at = batch[-1].sampled_at
                    self._state, self._error = "recording", None
            except Exception:
                logger.exception("History write failed; live monitoring continues")
                needs_init = True
                retry_after = time.monotonic() + RETRY_INTERVAL
                with self._lock:
                    self._dropped += len(batch)
                    self._state, self._error = "error", "History write failed; retrying"

    def stop(self, timeout=8):
        self._stop.set()
        if self._thread is not None:
            self._thread.join(timeout)
            if self._thread.is_alive():
                logger.warning("History writer did not stop within %.1fs", timeout)
            else:
                with self._lock:
                    self._state = "stopped"

    def status(self):
        with self._lock:
            ready = self._ready
            result = {
                "enabled": self.config.enabled, "state": self._state,
                "error": self._error, "last_saved_at": self._last_saved_at,
                "dropped_samples": self._dropped, "queue_depth": self._queue.qsize(),
                "interval_seconds": self.config.interval_seconds,
                "retention_days": self.config.retention_days, "max_rows": self.config.max_rows,
                "record_count": None, "oldest_at": None, "newest_at": None,
            }
        if ready and self._read_slots.acquire(blocking=False):
            try:
                result.update(self.store.stats())
            except (sqlite3.Error, OSError, ValueError):
                result.update(state="error", error="History read unavailable")
            finally:
                self._read_slots.release()
        return result

    def window(self, **kwargs):
        with self._lock:
            ready = self._ready
        if not ready or not self._read_slots.acquire(blocking=False):
            raise HistoryUnavailable()
        try:
            return self.store.window(**kwargs, min_bucket_seconds=self.config.interval_seconds)
        except (sqlite3.Error, OSError) as exc:
            raise HistoryUnavailable() from exc
        finally:
            self._read_slots.release()
