import json
import os
import socket
import subprocess
import sys
from types import SimpleNamespace as NS
import unittest
from unittest.mock import patch

import httpx
import psutil
import app as imc
import analysis_api as api
import network_snapshot as net


def region(start=0x123456789abcdef0, size=4096, protection=5):
    return {
        "start": hex(start), "size_bytes": str(size), "protection": protection,
        "max_protection": 7, "user_tag": 1, "share_mode": 2, "flags": 0,
        "resident_pages": 2, "swapped_out_pages": 1, "dirty_pages": 1,
        "private_resident_pages": 1, "shared_resident_pages": 1,
    }


def payload(regions=None, *, cursor="0x0", next_cursor=None, reason="end_of_map"):
    return {"pid": 42, "cursor": cursor, "host_page_size": 16384,
            "regions": [region()] if regions is None else regions,
            "next_cursor": next_cursor, "stop_reason": reason}


def sockets_payload():
    return {
        "pid": 42, "enumerated_count": 2, "possibly_truncated": False,
        "sockets": [
            {"fd": 12, "protocol": "TCP", "family": "IPv4", "state": "ESTABLISHED",
             "local": {"address": "127.0.0.1", "port": 1234},
             "remote": {"address": "127.0.0.1", "port": 4321}},
            {"fd": 13, "protocol": "UDP", "family": "IPv6", "state": "NONE",
             "local": {"address": "::1", "port": 53}, "remote": None},
        ],
    }


class RegionParserTests(unittest.TestCase):
    def test_64bit_addresses_and_permissions(self):
        p = api.parse_regions(payload(), cursor=0, limit=128)
        self.assertEqual(p["regions"][0]["start"], "0x123456789abcdef0")
        self.assertEqual(p["regions"][0]["end_exclusive"], "0x123456789abceef0")
        self.assertEqual(p["regions"][0]["rwx"], "r-x")
        self.assertEqual(p["regions"][0]["max_rwx"], "rwx")
        self.assertEqual(p["regions"][0]["share_mode_name"], "PRIVATE")
        self.assertEqual(p["mapped_bytes"], "4096")

    def test_continuation_and_totals(self):
        p = api.parse_regions(payload([region(0x1000, 4096, 3), region(0x3000, 8192, 3)],
            reason="limit", next_cursor="0x5000"), cursor=0, limit=2)
        self.assertEqual(p["next_cursor"], "0x5000")
        self.assertEqual(p["mapped_bytes"], "12288")
        self.assertEqual(p["resident_pages_sum"], 4)
        self.assertEqual(p["permissions"], [{"rwx": "rw-", "region_count": 2, "mapped_bytes": "12288"}])

    def test_partial_and_empty_continuation(self):
        p = api.parse_regions(payload([region()], reason="map_changed"), cursor=0, limit=128)
        self.assertIsNone(p["next_cursor"])
        self.assertEqual(p["stop_reason"], "map_changed")
        p = api.parse_regions(payload([], cursor="0x5000"), cursor=0x5000, limit=128)
        self.assertEqual(p["region_count"], 0)

    def test_reject_overlap_overflow_and_zero(self):
        cases = [
            payload([region(0x1000, 8192), region(0x2000)]),
            payload([region(2**64 - 2, 4)]),
            payload([region(0x1000, 0)]),
        ]
        for case in cases:
            with self.subTest(case=case):
                with self.assertRaises(ValueError):
                    api.parse_regions(case, cursor=0, limit=128)

    def test_reject_wrong_cursor_or_next(self):
        with self.assertRaises(ValueError):
            api.parse_regions(payload(cursor="0x10"), cursor=0, limit=128)
        with self.assertRaises(ValueError):
            api.parse_regions(payload([region(0x1000)], reason="limit", next_cursor="0x1000"),
                              cursor=0, limit=1)


class NetworkParserTests(unittest.TestCase):
    def test_endpoint_and_counts(self):
        data = api.parse_sockets(sockets_payload())
        self.assertEqual(data["tcp_count"], 1)
        self.assertEqual(data["udp_count"], 1)
        self.assertEqual(data["established_count"], 1)
        self.assertFalse(data["traffic_bytes_available"])
        self.assertIsNone(data["sockets"][1]["remote"])

    def test_invalid_address_family_or_port(self):
        for endpoint in ({"address": "::1", "port": 10}, {"address": "localhost", "port": 10},
                         {"address": "127.0.0.1", "port": 65536}):
            data = sockets_payload()
            data["sockets"][0]["local"] = endpoint
            with self.assertRaises(ValueError):
                api.parse_sockets(data)

    def test_snapshot_bounds_output(self):
        sample = NS(fd=1, family=socket.AF_INET, type=socket.SOCK_DGRAM,
                    laddr=("127.0.0.1", 1), raddr=(), status="NONE")
        data = net.collect(42, process_factory=lambda _: NS(net_connections=lambda **kw: [sample] * 600))
        self.assertEqual(len(data["sockets"]), net.MAX_SOCKETS)
        self.assertTrue(data["possibly_truncated"])
        self.assertEqual(data["enumerated_count"], 600)

    def test_live_loopback_socket(self):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
            listener.bind(("127.0.0.1", 0))
            listener.listen(1)
            port = listener.getsockname()[1]
            data = net.collect(os.getpid())
            self.assertTrue(any(s["protocol"] == "TCP" and s["state"] == "LISTEN"
                and s["local"] == {"address": "127.0.0.1", "port": port}
                for s in data["sockets"]))


class AnalysisApiTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.client = httpx.AsyncClient(
            transport=httpx.ASGITransport(app=imc.app, client=("127.0.0.1", 1234)),
            base_url="http://127.0.0.1")
        self.addAsyncCleanup(self.client.aclose)

    @staticmethod
    def process(created=123):
        return NS(create_time=lambda: created, name=lambda: "demo")

    async def call(self, path, data=None, code=0, *, error=None, processes=None):
        result = subprocess.CompletedProcess([], code, json.dumps(data), "/private/path")
        with patch.object(api.psutil, "Process", side_effect=processes or [self.process(), self.process()]), \
             patch.object(api.subprocess, "run", side_effect=error, return_value=result) as run:
            response = await self.client.get(path)
        return response, run

    async def test_memory_api_identity_metadata_and_no_cache(self):
        response, run = await self.call("/api/processes/42/regions?create_time=123", payload())
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["cache-control"], "no-store")
        self.assertEqual(response.json()["regions"][0]["rwx"], "r-x")
        self.assertEqual(run.call_args.args[0], [str(api.REGION_HELPER), "42", "0x0", "128"])
        self.assertEqual(run.call_args.kwargs["timeout"], 5)

    async def test_network_api_identity(self):
        response, run = await self.call("/api/processes/42/network?create_time=123", sockets_payload())
        self.assertEqual(response.status_code, 200)
        self.assertFalse(response.json()["traffic_bytes_available"])
        self.assertEqual(run.call_args.args[0], [sys.executable, str(api.NETWORK_HELPER), "42"])

    async def test_stale_identity_before_helper(self):
        response, run = await self.call("/api/processes/42/regions?create_time=124", payload())
        self.assertEqual(response.status_code, 409)
        run.assert_not_called()

    async def test_pid_reuse_during_analysis(self):
        response, _ = await self.call("/api/processes/42/regions?create_time=123", payload(),
                                      processes=[self.process(), self.process(124)])
        self.assertEqual(response.status_code, 409)

    async def test_invalid_pid_cursor_and_limit(self):
        for path in ("/api/processes/0/regions?create_time=123",
                     "/api/processes/42/regions?create_time=123&limit=513",
                     "/api/processes/42/regions?create_time=123&cursor=0x123456789abcdef01",
                     "/api/processes/42/network?create_time=nan",
                     "/api/processes/42/network"):
            with self.subTest(path=path):
                response = await self.client.get(path)
                self.assertIn(response.status_code, (400, 422))

    async def test_helper_errors_are_explicit_sanitized(self):
        for code, expected in [(3, 403), (4, 404), (1, 502)]:
            response, _ = await self.call("/api/processes/42/regions?create_time=123", code=code)
            self.assertEqual(response.status_code, expected)
            self.assertNotIn("/private/path", response.text)
        response, _ = await self.call("/api/processes/42/network?create_time=123",
                                      error=subprocess.TimeoutExpired("helper", 5))
        self.assertEqual(response.status_code, 504)
        response, _ = await self.call("/api/processes/42/regions?create_time=123",
                                      error=FileNotFoundError("/private/path"))
        self.assertEqual(response.status_code, 503)
        self.assertNotIn("/private/path", response.text)

    async def test_invalid_helper_payload(self):
        bad = payload()
        bad["pid"] = 43
        response, _ = await self.call("/api/processes/42/regions?create_time=123", data=bad)
        self.assertEqual(response.status_code, 502)

    async def test_local_boundary_inherited(self):
        self.assertEqual((await self.client.get("/api/processes/42/network?create_time=123",
                         headers={"Host": "example.com"})).status_code, 400)
        self.assertEqual((await self.client.get("/analysis.js")).status_code, 200)


class LiveMacRegionTests(unittest.TestCase):
    @unittest.skipUnless(sys.platform == "darwin" and api.REGION_HELPER.is_file(),
                         "macOS compiled region helper required")
    def test_native_helper_self_process_metadata(self):
        result = subprocess.run([str(api.REGION_HELPER), str(os.getpid()), "0x0", "16"],
                                capture_output=True, text=True, timeout=5, check=True)
        data = json.loads(result.stdout)
        self.assertEqual(data["pid"], os.getpid())
        parsed = api.parse_regions(data, cursor=0, limit=16)
        self.assertGreater(parsed["region_count"], 0)
        self.assertLessEqual(parsed["region_count"], 16)
        self.assertGreater(int(parsed["mapped_bytes"]), 0)
