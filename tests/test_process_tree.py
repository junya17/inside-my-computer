import os
import subprocess
import sys
import unittest
from unittest.mock import patch
from types import SimpleNamespace

import httpx
import psutil

import app as imc
from process_tree import ProcessTracker, observe_process, scan_processes
from sampler import Sampler


def row(pid, created=10, ppid=1, name="test"):
    return {"pid": pid, "create_time": created, "ppid": ppid, "name": name}


class TrackerTests(unittest.TestCase):
    def setUp(self):
        self.rows = []
        self.time = 100
        self.tracker = ProcessTracker(scan=lambda: self.rows, wall_clock=lambda: self.time,
                                      clock=lambda: self.time, event_limit=3)

    def step(self, rows):
        self.time += 3
        self.rows = rows
        return self.tracker.collect()

    def test_first_baseline_and_pid_diffs(self):
        baseline = self.step([row(1), row(2)])
        self.assertEqual(baseline["events"], [])
        self.assertIsNone(baseline["previous_gap_seconds"])
        snapshot = self.step([row(1), row(3)])
        self.assertEqual(snapshot["event_counts"], {"appeared": 1, "disappeared": 1, "replaced": 0})
        self.assertEqual([(e["kind"], e["pid"]) for e in snapshot["events"]],
                         [("appeared", 3), ("disappeared", 2)])
        self.assertEqual(snapshot["events"][0]["observation_gap_seconds"], 3)
        self.assertEqual(snapshot["events"][0]["previous_observation_at"], 103)
        self.assertEqual(self.step([row(1), row(3)])["events"], snapshot["events"])
        self.assertEqual(baseline["event_counts"]["appeared"], 0)

    def test_reuse_after_metadata_gap(self):
        self.step([row(5, 11, name="old")])
        opaque = self.step([row(5, None, None, None)])
        self.assertEqual(opaque["unknown_identity_count"], 1)
        self.assertEqual(opaque["events"], [])
        reused = self.step([row(5, 12, name="new")])
        e = reused["events"][0]
        self.assertEqual(e["kind"], "replaced")
        self.assertEqual(e["previous_name"], "old")
        self.assertEqual(e["previous_create_time"], 11)
        self.assertEqual(e["observation_gap_seconds"], 6)

    def test_opaque_reappears_without_false_event(self):
        self.step([row(5, None, None, None)])
        known = self.step([row(5, 12)])
        self.assertEqual(known["events"], [])
        partial = self.step([row(5, 12, None, None)])
        self.assertEqual(partial["partial_metadata_count"], 1)
        self.assertEqual(partial["events"], [])
        self.assertEqual(self.step([row(5, 12)])["events"], [])

    def test_disappeared_then_reappeared_is_not_double_reuse(self):
        self.step([row(5, 11)])
        self.step([])
        final = self.step([row(5, 12)])
        self.assertEqual(final["event_counts"], {"appeared": 1, "disappeared": 1, "replaced": 0})

    def test_bounded_event_retention_and_immutable_old_snapshot(self):
        self.step([row(1)])
        first = self.step([row(2), row(3)])
        second = self.step([row(4), row(5)])
        self.assertEqual(len(second["events"]), 3)
        self.assertEqual(second["dropped_events"], 4)
        self.assertEqual(second["events"][0]["sequence"], 7)
        self.assertEqual(first["events"][0]["sequence"], 3)
        self.assertEqual(first["dropped_events"], 0)

    def test_failed_inventory_does_not_advance_baseline(self):
        self.step([row(1)])
        with self.assertRaises(RuntimeError):
            self.step([row(2), row(2)])
        final = self.step([row(2)])
        self.assertEqual(final["previous_gap_seconds"], 6)
        self.assertEqual(final["events"][0]["observation_gap_seconds"], 6)

    def test_pid_read_race_yields_unknown(self):
        proc = SimpleNamespace(create_time=lambda: 1, name=lambda: "old", ppid=lambda: 2)
        replacement = SimpleNamespace(create_time=lambda: 2)
        with patch("process_tree.psutil.Process", side_effect=[proc, replacement]):
            self.assertEqual(observe_process(8), row(8, None, None, None))

    def test_permission_denied_keeps_listed_pid(self):
        with patch("process_tree.psutil.pids", return_value=[8]), patch(
                "process_tree.psutil.Process", side_effect=psutil.AccessDenied(8)):
            self.assertEqual(scan_processes(), [row(8, None, None, None)])

    def test_oversized_and_empty_scan_fail_without_partial_list(self):
        for pids in ([], list(range(8193))):
            with patch("process_tree.psutil.pids", return_value=pids), patch(
                    "process_tree.observe_process") as observe:
                with self.assertRaises(RuntimeError):
                    scan_processes()
                observe.assert_not_called()

    def test_live_child_lifecycle(self):
        tracker = ProcessTracker()
        tracker.collect()
        proc = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(15)"])
        try:
            snapshot = tracker.collect()
            child = next(p for p in snapshot["processes"] if p["pid"] == proc.pid)
            self.assertEqual(child["ppid"], os.getpid())
            self.assertIsNotNone(child["create_time"])
            self.assertTrue(any(e["pid"] == proc.pid and e["kind"] == "appeared" for e in snapshot["events"]))
        finally:
            proc.terminate()
            proc.wait(timeout=5)
        snapshot = tracker.collect()
        self.assertTrue(any(e["pid"] == proc.pid and e["kind"] == "disappeared" for e in snapshot["events"]))


class TreeApiTests(unittest.IsolatedAsyncioTestCase):
    async def test_snapshot_not_resampled_and_static_script(self):
        tracker = ProcessTracker(scan=lambda: [row(1)])
        sampler = Sampler({"process_tree": (3, tracker.collect)})
        imc.app.state.sampler = sampler
        async with httpx.AsyncClient(transport=httpx.ASGITransport(
                app=imc.app, client=("127.0.0.1", 4321)), base_url="http://localhost") as client:
            self.assertEqual((await client.get("/api/process-tree")).status_code, 503)
            sampler.collect("process_tree")
            result = await client.get("/api/process-tree")
            self.assertEqual(result.status_code, 200)
            self.assertEqual(result.headers["Cache-Control"], "no-store")
            self.assertEqual(result.json(), (await client.get("/api/process-tree")).json())
            self.assertEqual(result.json()["events"], [])
            self.assertIn("sample_monotonic_ms", result.json())
            self.assertEqual((await client.get("/process_tree.js")).status_code, 200)
            self.assertIn("Process Tree", (await client.get("/")).text)
