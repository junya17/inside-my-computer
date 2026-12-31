import json
import os
import subprocess
import sys
import unittest
from types import SimpleNamespace as NS
from unittest.mock import patch

import httpx
import psutil
import app as imc
import analysis_api as api


class GrowthApiTests(unittest.IsolatedAsyncioTestCase):
    async def call(self, *, before=123, after=123, data=None, code=0, error=None):
        payload = {"pid":42, "possibly_truncated":False,
                   "descriptors":[{"fd":1,"type_code":6,"path":"private"}]}
        result = subprocess.CompletedProcess([], code, json.dumps(payload if data is None else data), "private")
        with patch.object(api.psutil, "Process", side_effect=[
                NS(create_time=lambda:before, memory_info=lambda:NS(rss=4096,vms=8192)),
                NS(create_time=lambda:after)]), patch.object(api.subprocess,"run",
                return_value=result, side_effect=error) as run:
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=imc.app,
                    client=("127.0.0.1",1234)),base_url="http://127.0.0.1") as client:
                response = await client.get("/api/processes/42/growth?create_time=123")
        return response,run

    async def test_only_aggregate_metadata(self):
        response,run = await self.call()
        self.assertEqual(response.status_code,200)
        result = response.json()
        self.assertEqual(set(result),{"pid","create_time","sampled_at","rss_bytes","vms_bytes",
                        "rss_monotonic_ms","fd_count","fd_monotonic_ms","fd_status"})
        self.assertEqual((result["rss_bytes"],result["vms_bytes"],result["fd_count"]),(4096,8192,1))
        self.assertGreater(result["rss_monotonic_ms"],0)
        self.assertGreaterEqual(result["fd_monotonic_ms"],result["rss_monotonic_ms"])
        self.assertEqual(response.headers["cache-control"],"no-store")
        self.assertNotIn("private",response.text)
        self.assertEqual(run.call_args.args[0],[str(api.FD_HELPER),"42"])

    async def test_fd_errors_preserve_memory_but_not_fd(self):
        for args,status in [({"code":3},"restricted"),({"code":1},"failed"),
                            ({"error":FileNotFoundError("secret")},"unavailable"),
                            ({"error":subprocess.TimeoutExpired("secret",5)},"timeout"),
                            ({"data":{"pid":43}},"failed")]:
            with self.subTest(args=args):
                response,_ = await self.call(**args)
                self.assertEqual(response.status_code,200)
                self.assertEqual(response.json()["fd_status"],status)
                self.assertIsNone(response.json()["fd_count"])
                self.assertIsNone(response.json()["fd_monotonic_ms"])
                self.assertEqual(response.json()["rss_bytes"],4096)

    async def test_truncated_not_a_count(self):
        data={"pid":42,"possibly_truncated":True,
              "descriptors":[{"fd":i,"type_code":1} for i in range(api.MAX_FDS)]}
        response,_=await self.call(data=data)
        self.assertEqual(response.json()["fd_status"],"truncated")
        self.assertIsNone(response.json()["fd_count"])

    async def test_identity_changed_or_ended_never_returns_observation(self):
        for args,status in [({"before":124},409),({"after":124},409),({"code":4},404)]:
            response,run=await self.call(**args)
            self.assertEqual(response.status_code,status)
            self.assertNotIn("rss_bytes",response.json())
            if "before" in args:
                run.assert_not_called()

    @unittest.skipUnless(sys.platform=="darwin","macOS native FD helper")
    async def test_live_own_process_growth_fd(self):
        pid=os.getpid()
        created=psutil.Process(pid).create_time()
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=imc.app,
                client=("127.0.0.1",1234)),base_url="http://127.0.0.1") as client:
            url=f"/api/processes/{pid}/growth?create_time={created}"
            first=(await client.get(url)).json()
            r,w=os.pipe()
            try:
                second=(await client.get(url)).json()
                self.assertEqual(first["fd_status"],"ok")
                self.assertEqual(second["fd_status"],"ok")
                self.assertGreaterEqual(second["fd_count"],first["fd_count"]+2)
            finally:
                os.close(r)
                os.close(w)
