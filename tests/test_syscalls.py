import json
import os
import subprocess
import sys
import unittest
from types import SimpleNamespace as NS
from unittest.mock import patch

import httpx
import app as imc
import analysis_api as api


def payload(**extra):
    return {"pid": 42, "mach_calls": 12, "unix_calls": 400, **extra}


class SyscallTests(unittest.TestCase):
    def test_allowlist_and_counter_bounds(self):
        self.assertEqual(api.parse_syscalls(payload(mach_calls=0, unix_calls=2**32-1,
                                                   secret="private")),
                         {"mach_calls": 0, "unix_calls": 2**32-1, "counter_bits": 32})
        for key in ("mach_calls", "unix_calls"):
            for value in (-1, 2**32, True, 2.5, "1", None):
                with self.subTest(key=key, value=value), self.assertRaises(ValueError):
                    api.parse_syscalls(payload(**{key: value}))

    @unittest.skipUnless(sys.platform == "darwin", "macOS native syscall helper")
    def test_native_own_process_pipe_activity(self):
        def snapshot():
            result = subprocess.run([str(api.SYSCALL_HELPER), str(os.getpid())],
                                    capture_output=True, text=True, timeout=5, check=True)
            raw = json.loads(result.stdout)
            self.assertEqual(set(raw), {"pid", "mach_calls", "unix_calls"})
            self.assertEqual(raw["pid"], os.getpid())
            return api.parse_syscalls(raw)
        before = snapshot()
        r, w = os.pipe()
        try:
            for _ in range(100):
                os.write(w, b"x")
                self.assertEqual(os.read(r, 1), b"x")
        finally:
            os.close(r)
            os.close(w)
        after = snapshot()
        self.assertGreater(after["unix_calls"], before["unix_calls"])
        self.assertGreaterEqual(after["mach_calls"], before["mach_calls"])


class SyscallApiTests(unittest.IsolatedAsyncioTestCase):
    async def call(self, *, created=123, after=123, code=0, error=None, data=None):
        result = subprocess.CompletedProcess([], code, json.dumps(payload() if data is None else data), "private")
        with patch.object(api.psutil, "Process", side_effect=[NS(create_time=lambda: created),
                NS(create_time=lambda: after)]), patch.object(api.subprocess, "run",
                return_value=result, side_effect=error) as run:
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=imc.app,
                    client=("127.0.0.1", 1234)), base_url="http://127.0.0.1") as client:
                resp = await client.get("/api/processes/42/syscalls?create_time=123")
            return resp, run

    async def test_route_allowlist_identity_timing(self):
        resp, run = await self.call(data=payload(path="private"))
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(set(resp.json()), {"pid", "create_time", "sampled_at",
                         "sample_monotonic_ms", "mach_calls", "unix_calls", "counter_bits"})
        self.assertGreater(resp.json()["sample_monotonic_ms"], 0)
        self.assertEqual(resp.headers["cache-control"], "no-store")
        self.assertEqual(run.call_args.args[0], [str(api.SYSCALL_HELPER), "42"])
        self.assertEqual(run.call_args.kwargs["timeout"], 5)
        self.assertNotIn("private", resp.text)

    async def test_identity_and_failure_modes(self):
        for kwargs, expected in [({"created": 124}, 409), ({"after": 124}, 409),
                ({"code": 3}, 403), ({"code": 4}, 404), ({"code": 1}, 502),
                ({"error": FileNotFoundError("private")}, 503),
                ({"error": subprocess.TimeoutExpired("private", 5)}, 504),
                ({"data": payload(pid=43)}, 502), ({"data": payload(mach_calls=-1)}, 502)]:
            with self.subTest(kwargs=kwargs):
                resp, run = await self.call(**kwargs)
                self.assertEqual(resp.status_code, expected)
                self.assertNotIn("private", resp.text)
                if kwargs.get("created"):
                    run.assert_not_called()
