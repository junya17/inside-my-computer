import concurrent.futures
import threading
import unittest
from unittest.mock import Mock

from sampler import Sampler, SnapshotUnavailable


class SamplerTests(unittest.TestCase):
    def setUp(self):
        self.now = 100.0
        self.collector = Mock(return_value={"value": 7})
        self.sampler = Sampler({"system": (1, self.collector)},
                               clock=lambda: self.now, wall_clock=lambda: 1000)

    def test_not_ready_then_stale(self):
        with self.assertRaises(SnapshotUnavailable):
            self.sampler.latest("system", max_age=10)
        self.sampler.collect("system")
        self.assertEqual(self.sampler.latest("system", max_age=10).data, {"value": 7})
        self.now += 11
        with self.assertRaises(SnapshotUnavailable):
            self.sampler.latest("system", max_age=10)

    def test_concurrent_readers_do_not_collect(self):
        self.sampler.collect("system")
        with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
            snapshots = list(pool.map(lambda _: self.sampler.latest("system", max_age=10),
                                      range(30)))
        self.assertTrue(all(s is snapshots[0] for s in snapshots))
        self.collector.assert_called_once()

    def test_failed_sample_unavailable_then_recovers(self):
        self.sampler.collect("system")
        self.collector.side_effect = RuntimeError("simulated failure")
        with self.assertLogs("sampler", "ERROR"):
            self.sampler.collect("system")
        with self.assertRaises(SnapshotUnavailable):
            self.sampler.latest("system", max_age=10)
        self.collector.side_effect = None
        self.collector.return_value = {"value": 9}
        self.sampler.collect("system")
        self.assertEqual(self.sampler.latest("system", max_age=10).data["value"], 9)

    def test_worker_stops(self):
        collected = threading.Event()
        sampler = Sampler({"system": (0.1, lambda: collected.set())})
        sampler.start()
        try:
            self.assertTrue(collected.wait(3))
        finally:
            sampler.stop()
        self.assertFalse(sampler._thread.is_alive())
