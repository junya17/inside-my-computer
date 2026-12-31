import json
import subprocess
import unittest
from types import SimpleNamespace as NS
from unittest.mock import patch

import httpx
import app as imc
import analysis_api as api
from security_review import address_scope,review_network


def endpoint(address,port):
    return {"address":address,"port":port}


def socket_row(protocol,state,local=None,remote=None,family="IPv4",fd=1):
    return {"protocol":protocol,"state":state,"local":local,"remote":remote,"family":family,"fd":fd}


def payload(rows,partial=False):
    return {"pid":42,"sockets":rows,"enumerated_count":len(rows)+int(partial),"possibly_truncated":partial}


class SecurityReviewTests(unittest.TestCase):
    def test_address_scope(self):
        for ip,expected in [
            ("127.0.0.1","loopback"),("::1","loopback"),("::ffff:127.0.0.1","loopback"),
            ("0.0.0.0","wildcard"),("::","wildcard"),("192.168.1.1","non_global"),
            ("100.64.0.1","non_global"),("10.0.0.1","non_global"),
            ("169.254.0.1","link_local"),("fe80::1","link_local"),
            ("224.0.0.1","multicast"),("ff02::1","multicast"),
            ("192.0.2.1","non_global"),("2001:db8::1","non_global"),
            ("8.8.8.8","global_unicast"),("::ffff:8.8.8.8","global_unicast"),
            ("2606:4700:4700::1111","global_unicast"),
        ]:
            with self.subTest(ip=ip):
                self.assertEqual(address_scope(ip),expected)

    def test_rules_and_dedup_metadata_only(self):
        remote=endpoint("8.8.8.8",443)
        rows=[socket_row("TCP","ESTABLISHED",endpoint("127.0.0.1",2000),remote),
              socket_row("TCP","ESTABLISHED",endpoint("127.0.0.1",2001),remote,fd=2),
              socket_row("TCP","SYN_SENT",remote=endpoint("1.1.1.1",443)),
              socket_row("TCP","ESTABLISHED",remote=endpoint("127.0.0.1",80)),
              socket_row("UDP","NONE",remote=endpoint("1.1.1.1",53)),
              socket_row("UDP","NONE",local=endpoint("0.0.0.0",53)),
              socket_row("TCP","LISTEN",local=endpoint("0.0.0.0",8000)),
              socket_row("TCP","LISTEN",local=endpoint("127.0.0.1",8000)),
              socket_row("TCP","LISTEN",local=endpoint("192.168.1.2",9000)),
              socket_row("TCP","LISTEN",local=endpoint("::",8080),family="IPv6")]
        d=review_network(api.parse_sockets(payload(rows,True)))
        self.assertTrue(d["possibly_truncated"])
        self.assertEqual(d["socket_count"],10)
        self.assertEqual(len(d["observations"]),5)
        self.assertEqual(sum(r["kind"]=="global_remote" for r in d["observations"]),2)
        self.assertEqual(sum(r["kind"]=="non_loopback_listener" for r in d["observations"]),3)
        self.assertTrue(all(set(r)=={"kind","protocol","scope","address","port"} for r in d["observations"]))

    def test_empty_and_no_global_multicast(self):
        d=review_network(api.parse_sockets(payload([
            socket_row("UDP","NONE",remote=endpoint("224.0.0.1",53)),
            socket_row("TCP","LISTEN",local=endpoint("::ffff:127.0.0.1",10),family="IPv6")
        ])))
        self.assertEqual(d["observations"],[])
        self.assertFalse(d["possibly_truncated"])


class SecurityReviewApiTests(unittest.IsolatedAsyncioTestCase):
    async def call(self,*,before=123,after=123,code=0,data=None):
        if data is None:
            data=payload([socket_row("TCP","LISTEN",local=endpoint("0.0.0.0",8080))])
        data["secret"]="private"
        result=subprocess.CompletedProcess([],code,json.dumps(data),"private")
        with patch.object(api.psutil,"Process",side_effect=[NS(create_time=lambda:before),
                    NS(create_time=lambda:after)]),patch.object(api.subprocess,"run",return_value=result) as run:
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=imc.app,
                    client=("127.0.0.1",1234)),base_url="http://127.0.0.1") as client:
                response=await client.get("/api/processes/42/review-network?create_time=123")
        return response,run

    async def test_metadata_only_and_identity(self):
        response,run=await self.call()
        self.assertEqual(response.status_code,200)
        d=response.json()
        self.assertEqual(set(d),{"pid","create_time","sampled_at","sample_monotonic_ms","observations",
                                "possibly_truncated","socket_count","enumerated_count"})
        self.assertEqual(d["observations"][0]["scope"],"wildcard")
        self.assertEqual(response.headers["cache-control"],"no-store")
        self.assertNotIn("private",response.text)
        self.assertEqual(run.call_args.args[0], [api.sys.executable,str(api.NETWORK_HELPER),"42"])
        self.assertEqual(run.call_args.kwargs["timeout"],5)

    async def test_errors_and_pid_reuse(self):
        for kwargs,status in [({"before":124},409),({"after":124},409),({"code":3},403),
                              ({"code":4},404),({"data":{"pid":43}},502)]:
            response,run=await self.call(**kwargs)
            self.assertEqual(response.status_code,status)
            self.assertNotIn("private",response.text)
            if "before" in kwargs:
                run.assert_not_called()
