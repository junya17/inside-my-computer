from dataclasses import replace
from pathlib import Path
import concurrent.futures
import os
import sqlite3
import tempfile
import threading
import time
import unittest
from unittest.mock import Mock, patch

from history import (FIELDS, HistoryConfig, HistoryRecorder, HistoryStore,
                     HistoryUnavailable, Record, QUEUE_SIZE)
from sampler import Sampler, Snapshot


def record(timestamp, cpu=None, memory=None, pressure="UNKNOWN", *, session="session", monotonic=None):
    return Record.from_snapshot(session, Snapshot({
        "cpu": cpu, "memory": memory, "memory_pressure": pressure,
        "pid": 42, "name": "should-not-be-stored",
    }, timestamp, timestamp if monotonic is None else monotonic))


def wait_for(predicate, timeout=3):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(.02)
    return False


class HistoryStoreTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.now = 1_800_000_000
        self.config = HistoryConfig(directory=Path(self.temp.name), max_rows=100)
        self.store = HistoryStore(self.config)
        self.store.initialize(now=self.now)

    def test_private_wal_and_allowlisted_schema(self):
        self.assertEqual(self.store.path.stat().st_mode & 0o777, 0o600)
        with sqlite3.connect(self.store.path) as conn:
            self.assertEqual(conn.execute("PRAGMA journal_mode").fetchone()[0], "wal")
            columns = {row[1] for row in conn.execute("PRAGMA table_info(system_samples)")}
        self.assertTrue(set(FIELDS).issubset(columns))
        self.assertNotIn("pid", columns)
        self.assertNotIn("name", columns)

    def test_persistence_and_dedup_across_reopen(self):
        sample = record(self.now - 10, 12.3, 50)
        self.assertEqual(self.store.write([sample, sample], now=self.now), 1)
        reopened = HistoryStore(self.config)
        reopened.initialize(now=self.now)
        self.assertEqual(reopened.stats()["record_count"], 1)
        # Same monotonic timestamp in a different server session is distinct.
        self.assertEqual(reopened.write([replace(sample, session_id="new")], now=self.now), 1)
        self.assertEqual(reopened.stats()["record_count"], 2)

    def test_bucket_means_peaks_missing_and_zero(self):
        start = self.now - 60
        records = [
            record(start + 2, 0, 20, "NORMAL"),
            record(start + 3, 80, 40, "WARN"),
            record(start + 25, None, 30, "CRITICAL"),
            record(self.now, 99, 99),  # right boundary excluded
        ]
        self.store.write(records, now=self.now)
        window = self.store.window(start=start, end=self.now, max_points=6)
        a, gap, c, *_ = window["points"]
        self.assertEqual(window["bucket_seconds"], 10)
        self.assertEqual(window["sample_count"], 3)
        self.assertEqual(a["cpu"], 40)
        self.assertEqual(a["cpu_peak"], 80)
        self.assertEqual(a["memory"], 30)
        self.assertEqual(a["memory_pressure"], "WARN")
        self.assertEqual(gap["sample_count"], 0)
        self.assertIsNone(gap["cpu"])
        self.assertEqual(c["sample_count"], 1)
        self.assertIsNone(c["cpu"])
        self.assertEqual(c["memory_pressure"], "CRITICAL")

    def test_zero_and_invalid_metric_not_confused(self):
        self.store.write([record(self.now - 10, 0, float("nan")),
                          record(self.now - 5, -2, 101)], now=self.now)
        points = self.store.window(start=self.now - 20, end=self.now, max_points=4)["points"]
        self.assertEqual(points[2]["cpu"], 0)
        self.assertIsNone(points[2]["memory"])
        self.assertIsNone(points[3]["cpu"])
        self.assertIsNone(points[3]["memory"])

    def test_retention_and_exact_row_cap(self):
        old = self.now - 8 * 86400
        rows = [record(self.now - 200 + i, i % 100, 10) for i in range(130)]
        self.store.write([record(old)] + rows, now=self.now)
        stats = self.store.stats()
        self.assertEqual(stats["record_count"], 100)
        self.assertAlmostEqual(stats["oldest_at"], self.now - 170)
        self.assertEqual(stats["newest_at"], self.now - 71)

    def test_retention_on_restart(self):
        self.store.write([record(self.now - 60)], now=self.now)
        self.store.initialize(now=self.now + 8 * 86400)
        self.assertEqual(self.store.stats()["record_count"], 0)

    def test_read_only_concurrent_with_writer(self):
        start = self.now - 100
        with concurrent.futures.ThreadPoolExecutor(max_workers=5) as pool:
            futures = [pool.submit(self.store.window, start=start, end=self.now, max_points=20)
                       for _ in range(8)]
            self.store.write([record(start + i, 20, 30) for i in range(50)], now=self.now)
            for future in futures:
                self.assertEqual(len(future.result()["points"]), 20)
        self.assertEqual(self.store.stats()["record_count"], 50)

    def test_invalid_range_is_bounded(self):
        for start, end, points in [(0, 31 * 86400, 360), (0, 0, 20), (0, 60, 721)]:
            with self.subTest(start=start, end=end, points=points):
                with self.assertRaises(ValueError):
                    self.store.window(start=start, end=end, max_points=points)

    def test_public_directory_and_database_refused(self):
        os.chmod(self.config.directory, 0o755)
        try:
            with self.assertRaises(PermissionError):
                self.store.initialize(now=self.now)
        finally:
            os.chmod(self.config.directory, 0o700)
        os.chmod(self.store.path, 0o644)
        with self.assertRaises(PermissionError):
            self.store.initialize(now=self.now)

    def test_unrelated_database_not_overwritten(self):
        another = self.config.directory / "another"
        another.mkdir(mode=0o700)
        store = HistoryStore(replace(self.config, directory=another))
        with sqlite3.connect(store.path) as conn:
            conn.execute("CREATE TABLE unrelated (value INTEGER)")
        os.chmod(store.path, 0o600)
        with self.assertRaises(ValueError):
            store.initialize(now=self.now)
        with sqlite3.connect(store.path) as conn:
            self.assertIsNotNone(conn.execute("SELECT name FROM sqlite_master WHERE name='unrelated'").fetchone())


class RecorderTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.config = HistoryConfig(directory=Path(self.temp.name), interval_seconds=5)
        self.now = time.time()

    def test_disabled_does_not_create_database(self):
        rec = HistoryRecorder(replace(self.config, enabled=False))
        rec.start()
        rec.submit("system", Snapshot({"cpu": 20}, self.now, 1))
        rec.stop()
        self.assertEqual(rec.status()["state"], "disabled")
        self.assertFalse(rec.store.path.exists())
        with self.assertRaises(HistoryUnavailable):
            rec.window(start=0, end=60, max_points=6)

    def test_recording_uses_interval_and_shutdown_flush(self):
        rec = HistoryRecorder(self.config)
        rec.start()
        try:
            for t in range(16):
                rec.submit("system", Snapshot({"cpu": 20}, self.now + t, t))
            rec.submit("processes", Snapshot({"cpu": 99}, self.now + 20, 20))
        finally:
            rec.stop()
        self.assertEqual(rec.store.stats()["record_count"], 4)
        self.assertEqual(rec.status()["state"], "stopped")
        self.assertEqual(rec.status()["dropped_samples"], 0)

    def test_queue_bounded_when_writer_blocks(self):
        entered, release = threading.Event(), threading.Event()
        store = Mock()
        store.stats.return_value = {}
        store.write.side_effect = lambda *_: (entered.set(), release.wait(2))
        rec = HistoryRecorder(self.config, store=store)
        rec.start()
        try:
            rec.submit("system", Snapshot({}, self.now, 0))
            self.assertTrue(entered.wait(2))
            started = time.monotonic()
            for i in range(1, QUEUE_SIZE + 20):
                rec.submit("system", Snapshot({}, self.now, i * 5))
            self.assertLess(time.monotonic() - started, 1)
            self.assertLessEqual(rec.status()["queue_depth"], QUEUE_SIZE)
            self.assertGreater(rec.status()["dropped_samples"], 0)
        finally:
            release.set()
            rec.stop()

    def test_writer_recovers_after_failure(self):
        store = Mock()
        store.stats.return_value = {}
        store.write.side_effect = [sqlite3.OperationalError("simulated"), 1]
        with patch("history.RETRY_INTERVAL", .01), self.assertLogs("history", "ERROR"):
            rec = HistoryRecorder(self.config, store=store)
            rec.start()
            try:
                rec.submit("system", Snapshot({}, self.now, 0))
                self.assertTrue(wait_for(lambda: rec.status()["dropped_samples"] == 1))
                self.assertTrue(wait_for(lambda: store.initialize.call_count >= 2))
                rec.submit("system", Snapshot({}, self.now + 5, 5))
                self.assertTrue(wait_for(lambda: rec.status()["last_saved_at"] is not None))
                self.assertEqual(rec.status()["state"], "recording")
            finally:
                rec.stop()

    def test_invalid_storage_does_not_block_live_sampling(self):
        os.chmod(self.config.directory, 0o755)
        rec = HistoryRecorder(self.config)
        sampler = Sampler({"system": (.05, lambda: {"cpu": 42})},
                          on_snapshot=rec.submit)
        try:
            with self.assertLogs("history", "ERROR"):
                rec.start()
                sampler.start()
                self.assertTrue(wait_for(lambda: rec.status()["state"] == "error"))
                self.assertTrue(wait_for(lambda: rec.status()["dropped_samples"] > 0))
                self.assertEqual(sampler.latest("system", max_age=2).data["cpu"], 42)
        finally:
            sampler.stop()
            rec.stop()
            os.chmod(self.config.directory, 0o700)

    def test_environment_validation(self):
        with patch.dict(os.environ, {"IMC_HISTORY_INTERVAL": "0"}):
            with self.assertRaises(ValueError):
                HistoryConfig.from_env()


class RecordingIntervalBucketTests(unittest.TestCase):
    def test_minimum_bucket_matches_recorder_cadence(self):
        with tempfile.TemporaryDirectory() as directory:
            now = time.time()
            store = HistoryStore(HistoryConfig(directory=Path(directory), interval_seconds=5))
            store.initialize(now=now)
            store.write([record(now-10+i*5, 10) for i in range(2)], now=now)
            data = store.window(start=now-60,end=now,max_points=360,min_bucket_seconds=5)
            self.assertEqual(data["bucket_seconds"],5)
            self.assertEqual(len(data["points"]),12)
            self.assertEqual(data["sample_count"],2)
