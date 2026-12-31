import tempfile
from pathlib import Path
import time
import unittest

import httpx

import app as imc
from history import HistoryConfig, HistoryRecorder
from sampler import Snapshot


class HistoryApiTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.now = time.time()
        self.rec = HistoryRecorder(HistoryConfig(directory=Path(self.temp.name), interval_seconds=5))
        self.rec.start()
        self.rec.submit("system", Snapshot({"cpu": 25, "memory": 50}, self.now - 5, 1))
        self.rec.stop()
        self.old = getattr(imc.app.state, "history", None)
        imc.app.state.history = self.rec
        self.client = httpx.AsyncClient(
            transport=httpx.ASGITransport(app=imc.app, client=("127.0.0.1", 1234)),
            base_url="http://127.0.0.1")
        self.addAsyncCleanup(self.client.aclose)

    async def asyncTearDown(self):
        imc.app.state.history = self.old

    async def test_history_status_and_cache_control(self):
        response = await self.client.get("/api/history/status")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["record_count"], 1)
        self.assertNotIn(self.temp.name, response.text)
        self.assertEqual(response.headers["Cache-Control"], "no-store")

    async def test_history_window_aggregated(self):
        response = await self.client.get("/api/history/system", params={
            "seconds": 60, "end": self.now, "max_points": 6})
        self.assertEqual(response.status_code, 200)
        data = response.json()
        self.assertEqual(data["sample_count"], 1)
        self.assertEqual(len(data["points"]), 6)
        self.assertEqual(data["points"][-1]["cpu"], 25)
        self.assertEqual(response.headers["Cache-Control"], "no-store")

    async def test_history_bucket_no_shorter_than_recording_cadence(self):
        response = await self.client.get("/api/history/system", params={
            "seconds": 60, "end": self.now, "max_points": 360})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["bucket_seconds"], 5)
        self.assertEqual(len(response.json()["points"]), 12)

    async def test_history_request_bounds(self):
        for params in ({"seconds": 31 * 86400}, {"seconds": 1}, {"max_points": 721},
                       {"end": "nan"}, {"end": "-1"}):
            with self.subTest(params=params):
                self.assertEqual((await self.client.get("/api/history/system", params=params)).status_code, 422)

    async def test_history_disabled_and_static_route(self):
        imc.app.state.history = HistoryRecorder(HistoryConfig(enabled=False))
        self.assertEqual((await self.client.get("/api/history/system")).status_code, 503)
        self.assertFalse((await self.client.get("/api/history/status")).json()["enabled"])
        self.assertEqual((await self.client.get("/history.js")).status_code, 200)

    async def test_history_host_validation(self):
        self.assertEqual((await self.client.get("/api/history/system",
                         headers={"Host": "example.com"})).status_code, 400)


class HistoryLifecycleTests(unittest.IsolatedAsyncioTestCase):
    async def test_persists_across_app_lifespans(self):
        import asyncio
        import os
        from unittest.mock import patch

        old_history = getattr(imc.app.state, "history", None)
        old_sampler = getattr(imc.app.state, "sampler", None)
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {
            "IMC_HISTORY_ENABLED": "1", "IMC_HISTORY_DIR": directory,
            "IMC_HISTORY_INTERVAL": "1", "IMC_HISTORY_RETENTION_DAYS": "7",
            "IMC_HISTORY_MAX_ROWS": "100"}), patch.object(
                imc, "collect_system_info", return_value={"cpu": 12, "memory": 34}), patch.object(
                imc, "collect_processes", return_value=[]):
            try:
                for minimum in (1, 2):
                    async with imc.lifespan(imc.app):
                        for _ in range(100):
                            if (imc.app.state.history.status()["record_count"] or 0) >= minimum:
                                break
                            await asyncio.sleep(.03)
                        else:
                            self.fail("Recorder did not persist expected samples")
                self.assertGreaterEqual(imc.app.state.history.store.stats()["record_count"], 2)
            finally:
                imc.app.state.history = old_history
                imc.app.state.sampler = old_sampler
