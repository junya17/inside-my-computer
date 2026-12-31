import json
import os
import socket
import subprocess
import sys
import tempfile
import unittest
from types import SimpleNamespace as NS
from unittest.mock import patch

import httpx
import psutil
import app as imc
import analysis_api as api


def payload(rows=None, partial=False):
    return {"pid": 42, "possibly_truncated": partial, "descriptors":
            rows if rows is not None else [{"fd": 1, "type_code": 6, "path": "/secret"},
                                         {"fd": 7, "type_code": 2},
                                         {"fd": 8, "type_code": 999}]}


class FDTests(unittest.TestCase):
    def test_allowlist_counts_standard_slot_unknown(self):
        d = api.parse_fds(payload())
        self.assertEqual(d["fd_count"], 3)
        self.assertEqual(d["type_counts"], {"PIPE": 1, "SOCKET": 1, "UNKNOWN": 1})
        self.assertEqual(d["descriptors"][0]["standard_slot"], "stdout")
        self.assertNotIn("/secret", json.dumps(d))
        self.assertEqual(set(d["descriptors"][0]), {"fd", "type_code", "kind", "standard_slot"})

    def test_limit_is_lower_bound_not_total(self):
        d = api.parse_fds(payload([{"fd": i, "type_code": 1} for i in range(api.MAX_FDS)], True))
        self.assertIsNone(d["fd_count"])
        self.assertEqual(d["observed_count"], api.MAX_FDS)

    def test_invalid_rows_and_flags(self):
        for d in [payload([{"fd": 1, "type_code": 1}]*2),
                  payload([{"fd": -1, "type_code": 1}]),
                  payload([{"fd": True, "type_code": 1}]),
                  payload([{"fd": 1, "type_code": -1}]), payload([], True),
                  payload([{"fd": i, "type_code": 1} for i in range(api.MAX_FDS+1)], True)]:
            with self.subTest(d=str(d)[:80]), self.assertRaises(ValueError):
                api.parse_fds(d)

    def test_modern_type_codes(self):
        d = api.parse_fds(payload([{"fd": i, "type_code": i} for i in (9, 10, 11)]))
        self.assertEqual(d["type_counts"], {"NETPOLICY": 1, "CHANNEL": 1, "NEXUS": 1})

    def test_zero_is_valid(self):
        self.assertEqual(api.parse_fds(payload([]))["fd_count"], 0)

    @unittest.skipUnless(sys.platform == "darwin", "macOS native FD helper")
    def test_native_metadata_only_file_pipe_socket(self):
        r, w = os.pipe()
        try:
            with tempfile.TemporaryFile() as f, socket.socket() as sock:
                result = subprocess.run([str(api.FD_HELPER), str(os.getpid())],
                                        capture_output=True, text=True, timeout=5, check=True)
                raw = json.loads(result.stdout)
                self.assertTrue(all(set(row) == {"fd", "type_code"} for row in raw["descriptors"]))
                d = api.parse_fds(raw)
                by_fd = {item["fd"]: item["kind"] for item in d["descriptors"]}
                self.assertEqual(by_fd[f.fileno()], "VNODE")
                self.assertEqual(by_fd[r], "PIPE")
                self.assertEqual(by_fd[w], "PIPE")
                self.assertEqual(by_fd[sock.fileno()], "SOCKET")
        finally:
            os.close(r)
            os.close(w)


class FDApiTests(unittest.IsolatedAsyncioTestCase):
    async def call(self, *, created=123, after=123, code=0, error=None, data=None):
        result = subprocess.CompletedProcess([], code, json.dumps(payload() if data is None else data), "/private/secret")
        with patch.object(api.psutil, "Process", side_effect=[NS(create_time=lambda: created),
                NS(create_time=lambda: after)]), patch.object(api.subprocess, "run",
                return_value=result, side_effect=error) as run:
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=imc.app,
                    client=("127.0.0.1", 1234)), base_url="http://127.0.0.1") as client:
                resp = await client.get("/api/processes/42/fds?create_time=123")
            return resp, run

    async def test_route_does_not_even_query_name(self):
        resp, run = await self.call()
        self.assertEqual(resp.status_code, 200)
        self.assertNotIn("name", resp.json())
        self.assertNotIn("secret", resp.text)
        self.assertEqual(resp.headers["cache-control"], "no-store")
        self.assertEqual(run.call_args.args[0], [str(api.FD_HELPER), "42"])
        self.assertEqual(run.call_args.kwargs["timeout"], 5)

    async def test_reused_identity_and_errors(self):
        for kwargs, expected in [({"created": 124}, 409), ({"after": 124}, 409),
                ({"code": 3}, 403), ({"code": 4}, 404), ({"code": 1}, 502),
                ({"error": FileNotFoundError("/secret")}, 503),
                ({"error": subprocess.TimeoutExpired("secret", 5)}, 504)]:
            resp, run = await self.call(**kwargs)
            self.assertEqual(resp.status_code, expected)
            self.assertNotIn("secret", resp.text)
            if kwargs.get("created"): run.assert_not_called()
