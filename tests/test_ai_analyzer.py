import json
import subprocess
import unittest
from unittest.mock import patch

import httpx
from fastapi import HTTPException
import app as imc
import ai_analyzer as ai
import ollama_local as local


def evidence():
    return {"version":1,"history_available":True,"lifecycle_available":True,"buckets":[{
        "offset":0,"seconds":5,"samples":1,"cpu":10,"ram":60,"disk_read":0,
        "disk_write":0,"network_rx":0,"network_tx":0,"appeared":0,"disappeared":0,
        "pid_replaced":0,"name_changed":0,"parent_changed":0,"global_remote":0,
        "listener":0,"rss_growth":0,"fd_growth":0}]}


def request():
    return {"model":"qwen2.5:3b","consent":True,"evidence":evidence()}


def response():
    return {"summary":"観測上の仮説","hypotheses":[{"category":"insufficient_evidence",
            "confidence":"low","evidence_offsets":[0],"reason":"短い観測のみ"}],
            "checks":["collect_more"],"limitations":["原因は未確定"]}


class AnalyzerTests(unittest.TestCase):
    def test_request_strict_allowlist(self):
        for change in ("secret","model","consent","numeric_consent","missing","offset","boolean","unknown"):
            payload=request()
            b=payload["evidence"]["buckets"][0]
            if change=="secret":b["pid"]=123
            if change=="model":payload["model"]="cloud:latest"
            if change=="consent":payload["consent"]=False
            if change=="numeric_consent":payload["consent"]=1
            if change=="missing":b["samples"]=0
            if change=="offset":b["offset"]=2
            if change=="boolean":b["samples"]=True
            if change=="unknown":payload["evidence"]["lifecycle_available"]=False
            with self.subTest(change=change),self.assertRaises(ai.ValidationError):
                ai.AnalysisRequest.model_validate_json(json.dumps(payload))

    def test_validated_response_and_fixed_helper(self):
        payload=ai.AnalysisRequest.model_validate_json(json.dumps(request()))
        complete=subprocess.CompletedProcess([],0,json.dumps(response()),"private")
        with patch.object(ai.subprocess,"run",return_value=complete) as run:
            result=ai.run_local_model(payload)
        self.assertEqual(result["status"],"unverified_hypotheses")
        self.assertEqual(result["evidence"],payload.evidence.model_dump())
        kwargs=run.call_args.kwargs
        sent=json.loads(kwargs["input"])
        self.assertEqual(run.call_args.args[0],[ai.sys.executable,str(ai.HELPER)])
        self.assertEqual(kwargs["timeout"],60)
        self.assertFalse(sent["stream"])
        self.assertEqual(sent["model"],"qwen2.5:3b")
        self.assertNotIn("tools",sent)
        self.assertEqual(json.loads(sent["messages"][1]["content"]),evidence())

    def test_duplicate_hypotheses_and_checks_are_consolidated(self):
        payload=request()
        payload["evidence"]["buckets"][0]["fd_growth"]=1
        parsed=ai.AnalysisRequest.model_validate_json(json.dumps(payload))
        model=response()
        model["hypotheses"]=[
            {"category":"fd_growth","confidence":"medium","evidence_offsets":[0],"reason":"FDの候補"},
            {"category":"fd_growth","confidence":"low","evidence_offsets":[0],"reason":"別の表現"},
            {"category":"cpu_workload","confidence":"medium","evidence_offsets":[0],"reason":"根拠のないCPU負荷"},
        ]
        model["checks"]=["collect_more","collect_more","inspect_fd"]
        model["limitations"]=["不確実","不確実"]
        complete=subprocess.CompletedProcess([],0,json.dumps(model),"")
        with patch.object(ai.subprocess,"run",return_value=complete):
            result=ai.run_local_model(parsed)["result"]
        self.assertEqual([h["category"] for h in result["hypotheses"]],
                         ["fd_growth","insufficient_evidence"])
        self.assertEqual(result["hypotheses"][0]["reason"],"FDの候補")
        self.assertEqual(result["hypotheses"][1]["confidence"],"low")
        self.assertNotIn("根拠のないCPU負荷",json.dumps(result,ensure_ascii=False))
        self.assertEqual(result["checks"],["inspect_fd","collect_more"])
        self.assertEqual(result["limitations"],["不確実"])

    def test_normal_lifecycle_and_uncited_growth_do_not_support_causal_claim(self):
        data=evidence()
        data["buckets"][0]["disappeared"]=2
        data["buckets"].append({**data["buckets"][0],"offset":1,"fd_growth":1})
        obs=ai.Evidence.model_validate_json(json.dumps(data))
        model=response()
        model["hypotheses"]=[
            {"category":"process_changes","confidence":"medium","evidence_offsets":[0],"reason":"クラッシュ確定"},
            {"category":"fd_growth","confidence":"medium","evidence_offsets":[0],"reason":"FDリーク確定"},
            {"category":"insufficient_evidence","confidence":"medium","evidence_offsets":[1],"reason":"不明"},
        ]
        result=ai.qualify_result(ai.AnalysisResult.model_validate_json(json.dumps(model)),obs)
        self.assertEqual([h.category for h in result.hypotheses],["process_changes","insufficient_evidence"])
        self.assertTrue(all(h.confidence=="low" for h in result.hypotheses))
        self.assertIn("通常の起動・終了",result.hypotheses[0].reason)
        self.assertEqual(result.hypotheses[1].evidence_offsets,[0])
        self.assertEqual(result.checks[0],"inspect_fd")

    def test_rising_system_metrics_are_observation_not_proof(self):
        data=evidence()
        data["buckets"].append({**data["buckets"][0],"offset":1,"cpu":35,"ram":66})
        obs=ai.Evidence.model_validate_json(json.dumps(data))
        self.assertTrue(ai._supported("cpu_workload",obs.buckets))
        self.assertTrue(ai._supported("memory_growth",obs.buckets))
        self.assertFalse(ai._supported("fd_growth",obs.buckets))
        self.assertFalse(ai._supported("network_activity",obs.buckets))

    def test_bad_response_reference_and_timeout_release_slot(self):
        payload=ai.AnalysisRequest.model_validate_json(json.dumps(request()))
        wrong=response();wrong["hypotheses"][0]["evidence_offsets"]=[1]
        for result,exception,status in [
            (subprocess.CompletedProcess([],0,json.dumps(wrong),""),None,502),
            (subprocess.CompletedProcess([],0,"not json","secret"),None,502),
            (subprocess.CompletedProcess([],3,"","secret"),None,503),
            (None,subprocess.TimeoutExpired("secret",60),504),
        ]:
            with patch.object(ai.subprocess,"run",return_value=result,side_effect=exception):
                with self.assertRaises(HTTPException) as raised:ai.run_local_model(payload)
            self.assertEqual(raised.exception.status_code,status)
            self.assertTrue(ai.AI_SLOT.acquire(blocking=False))
            ai.AI_SLOT.release()

    def test_single_inference_slot(self):
        self.assertTrue(ai.AI_SLOT.acquire(blocking=False))
        try:
            with self.assertRaises(HTTPException) as raised:
                ai.run_local_model(ai.AnalysisRequest.model_validate_json(json.dumps(request())))
            self.assertEqual(raised.exception.status_code,429)
        finally:ai.AI_SLOT.release()


class LocalHelperTests(unittest.TestCase):
    def test_local_model_verification(self):
        row={"name":"qwen2.5:3b","model":"qwen2.5:3b","size":100,"digest":"a"*64}
        self.assertTrue(local.installed_local({"models":[row]},"qwen2.5:3b"))
        for change in [{"remote_model":"other"},{"remote_host":"remote"},{"size":0},{"digest":"bad"},{"name":"other"}]:
            self.assertFalse(local.installed_local({"models":[{**row,**change}]},"qwen2.5:3b"))
        self.assertFalse(local.installed_local({"models":[row,row]},"qwen2.5:3b"))
        self.assertFalse(local.installed_local({"models":[row]},"anything:cloud"))

    def test_fixed_loopback_and_paths(self):
        with patch.object(local.http.client,"HTTPConnection") as constructor:
            conn=constructor.return_value
            conn.getresponse.return_value.status=200
            conn.getresponse.return_value.read.return_value=b'{"models":[]}'
            self.assertEqual(local.call("GET","/api/tags",limit=100),{"models":[]})
            constructor.assert_called_once_with("127.0.0.1",11434,timeout=45)
            conn.getresponse.return_value.status=302
            with self.assertRaises(OSError):local.call("GET","/api/tags",limit=100)
        with self.assertRaises(ValueError):local.call("GET","/api/pull",limit=100)


class AIAPITests(unittest.IsolatedAsyncioTestCase):
    async def call(self,*,payload=None,raw=None,headers=None):
        default={"origin":"http://127.0.0.1","x-imc-intent":"local-analysis","content-type":"application/json"}
        with patch.object(ai,"run_local_model",return_value={"status":"unverified_hypotheses"}) as run:
            async with httpx.AsyncClient(transport=httpx.ASGITransport(app=imc.app,
                    client=("127.0.0.1",1234)),base_url="http://127.0.0.1") as client:
                result=await client.post("/api/ai/analyze",content=raw if raw is not None else json.dumps(request() if payload is None else payload),
                    headers=default if headers is None else headers)
        return result,run

    async def test_origin_and_intent_and_payload_gate(self):
        for values,status in [({"headers":{}},403),
            ({"headers":{"origin":"https://elsewhere.invalid","x-imc-intent":"local-analysis","content-type":"application/json"}},403),
            ({"headers":{"origin":"http://127.0.0.1","x-imc-intent":"local-analysis","content-type":"text/plain"}},415),
            ({"raw":"x"*(ai.MAX_BODY+1)},413),({"payload":{"secret":"private"}},422)]:
            result,run=await self.call(**values)
            self.assertEqual(result.status_code,status)
            self.assertNotIn("private",result.text)
            run.assert_not_called()

    async def test_valid_request(self):
        result,run=await self.call()
        self.assertEqual(result.status_code,200)
        self.assertEqual(result.headers["cache-control"],"no-store")
        run.assert_called_once()
