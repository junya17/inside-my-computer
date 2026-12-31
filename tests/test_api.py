import json
import subprocess
import unittest
from types import SimpleNamespace as NS
from unittest.mock import Mock, patch

import httpx
import psutil

import app as imc
from sampler import Sampler


class ApiTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.collect_system = Mock(return_value={"cpu": None})
        self.collect_processes = Mock(return_value=[
            {"pid": 1, "cpu": None, "rss_mib": 300},
            {"pid": 2, "cpu": 10, "rss_mib": 100},
            {"pid": 3, "cpu": 20, "rss_mib": None},
        ])
        self.sampler = Sampler({"system": (1, self.collect_system),
                                "processes": (2, self.collect_processes)})
        imc.app.state.sampler = self.sampler
        self.client = httpx.AsyncClient(
            transport=httpx.ASGITransport(app=imc.app, client=("127.0.0.1", 1234)),
            base_url="http://127.0.0.1")
        self.addAsyncCleanup(self.client.aclose)

    async def test_cold_start_returns_503(self):
        response = await self.client.get("/api/system")
        self.assertEqual(response.status_code, 503)

    async def test_system_reads_same_snapshot_and_no_cache(self):
        self.sampler.collect("system")
        one = await self.client.get("/api/system")
        two = await self.client.get("/api/system")
        self.assertEqual(one.status_code, 200)
        self.assertEqual(one.json(), two.json())
        self.assertIsNone(one.json()["cpu"])
        self.assertIn("sample_monotonic_ms", one.json())
        self.assertEqual(one.headers["Cache-Control"], "no-store")
        self.collect_system.assert_called_once()

    async def test_sort_does_not_resample(self):
        self.sampler.collect("processes")
        cpu = await self.client.get("/api/processes?sort=cpu")
        rss = await self.client.get("/api/processes?sort=rss")
        self.assertEqual(cpu.status_code, 200)
        self.assertEqual([p["pid"] for p in cpu.json()], [3, 2, 1])
        self.assertEqual([p["pid"] for p in rss.json()], [1, 2, 3])
        self.collect_processes.assert_called_once()

    async def test_bad_sort(self):
        self.assertEqual((await self.client.get("/api/processes?sort=invalid")).status_code, 422)

    async def test_host_rebinding_blocked(self):
        self.assertEqual((await self.client.get("/api/system", headers={"Host": "example.com"})).status_code, 400)

    async def test_non_loopback_client_blocked(self):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(
                app=imc.app, client=("192.0.2.1", 1234)),
                base_url="http://127.0.0.1") as remote:
            self.assertEqual((await remote.get("/api/system")).status_code, 403)

    async def test_invalid_pid_all_detail_routes(self):
        for suffix in ("", "/inspect", "/threads"):
            for pid in (0, -1, 2**31):
                with self.subTest(pid=pid, suffix=suffix):
                    self.assertEqual((await self.client.get(
                        f"/api/processes/{pid}{suffix}")).status_code, 400)

    async def test_missing_process(self):
        with patch.object(imc.psutil, "Process", side_effect=psutil.NoSuchProcess(42)):
            response = await self.client.get("/api/processes/42/inspect")
        self.assertEqual(response.status_code, 404)

    async def test_static_files(self):
        for path in ("/", "/script.js", "/style.css"):
            self.assertEqual((await self.client.get(path)).status_code, 200)

    def fake_process(self, created=1):
        return NS(name=lambda: "demo", create_time=lambda: created)

    def helper(self, *, pid=42, tid=2**53+1):
        return subprocess.CompletedProcess([], 0, stdout=json.dumps({
            "pid": pid, "thread_count": 2,
            "threads": [{"id": tid, "user_time": 1.0, "system_time": 0.1, "run_state": 1}],
        }), stderr="")

    async def call_threads(self, helper=None, *, error=None, processes=None):
        with patch.object(imc.psutil, "Process", side_effect=processes or
                          [self.fake_process(), self.fake_process()]), patch.object(
                              imc.subprocess, "run", return_value=helper, side_effect=error) as run:
            response = await self.client.get("/api/processes/42/threads")
            if run.called:
                self.assertEqual(run.call_args.args[0], [str(imc.LIBPROC_HELPER), "42"])
                self.assertEqual(run.call_args.kwargs["timeout"], 5)
        return response

    async def test_thread_id_precision_and_partial_sample(self):
        response = await self.call_threads(self.helper())
        self.assertEqual(response.status_code, 200)
        data = response.json()
        self.assertEqual(data["threads"][0]["tid"], str(2**53+1))
        self.assertEqual(data["thread_count"], 1)
        self.assertEqual(data["enumerated_thread_count"], 2)
        self.assertIn("sample_monotonic_ms", data)

    async def test_pid_reused_during_helper_call(self):
        response = await self.call_threads(self.helper(),
            processes=[self.fake_process(1), self.fake_process(2)])
        self.assertEqual(response.status_code, 409)

    async def test_helper_wrong_pid(self):
        self.assertEqual((await self.call_threads(self.helper(pid=99))).status_code, 502)

    async def test_invalid_thread_payload(self):
        for payload in ("bad json", "null", '{"pid":42,"thread_count":1,"threads":[{}]}'):
            with self.subTest(payload=payload):
                response = await self.call_threads(subprocess.CompletedProcess([], 0, payload, ""))
                self.assertEqual(response.status_code, 502)

    async def test_helper_exit_statuses_and_no_internal_details(self):
        for code, expected in [(3, 403), (4, 404), (1, 502)]:
            with self.subTest(code=code):
                response = await self.call_threads(subprocess.CompletedProcess([], code, "", "/private/path"))
                self.assertEqual(response.status_code, expected)
                self.assertNotIn("/private/path", response.text)

    async def test_helper_timeout(self):
        response = await self.call_threads(error=subprocess.TimeoutExpired("helper", 5))
        self.assertEqual(response.status_code, 504)

    async def test_helper_missing(self):
        response = await self.call_threads(error=FileNotFoundError("/private/path"))
        self.assertEqual(response.status_code, 503)
        self.assertNotIn("/private/path", response.text)


class LiveMacHelperTest(unittest.TestCase):
    @unittest.skipUnless(__import__("sys").platform == "darwin" and imc.LIBPROC_HELPER.is_file(),
                         "macOS compiled helper required")
    def test_native_helper_reads_own_process(self):
        import os
        result = subprocess.run([str(imc.LIBPROC_HELPER), str(os.getpid())],
                                capture_output=True, text=True, timeout=5, check=True)
        data = json.loads(result.stdout)
        self.assertEqual(data["pid"], os.getpid())
        self.assertGreater(len(data["threads"]), 0)
        self.assertLessEqual(len(data["threads"]), data["thread_count"])
        for thread in data["threads"]:
            self.assertGreater(thread["id"], 0)
            self.assertGreaterEqual(thread["user_time"], 0)
