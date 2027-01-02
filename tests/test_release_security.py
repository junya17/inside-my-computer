import unittest
import httpx
import app as imc


class ReleaseSecurityTests(unittest.IsolatedAsyncioTestCase):
    async def call(self,path="/",headers=None,address="127.0.0.1",method="GET"):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=imc.app,
                client=(address,1234)),base_url="http://127.0.0.1") as client:
            return await client.request(method,path,headers=headers)

    async def test_local_headers_and_no_external_docs(self):
        for path in ["/","/script.js","/ai_analyzer.js","/style.css","/process_workspace.js?v=workspace1",
                     "/script.js?v=rc1-chart2","/ai_analyzer.js?v=rc1-polish1","/style.css?v=rc1-polish1","/openapi.json"]:
            response=await self.call(path)
            self.assertEqual(response.status_code,200)
            self.assertEqual(response.headers["cache-control"],"no-store")
            csp=response.headers["content-security-policy"]
            self.assertIn("script-src 'self';",csp)
            self.assertIn("connect-src 'self';",csp)
            self.assertIn("frame-ancestors 'none'",csp)
            self.assertNotIn("'unsafe-eval'",csp)
            self.assertEqual(response.headers["x-content-type-options"],"nosniff")
            self.assertEqual(response.headers["x-frame-options"],"DENY")
            self.assertEqual(response.headers["cross-origin-resource-policy"],"same-origin")
            self.assertEqual(response.headers["referrer-policy"],"no-referrer")
        for path in ["/docs","/redoc"]:
            self.assertEqual((await self.call(path)).status_code,404)

    async def test_dashboard_uses_new_chart_asset_urls(self):
        response = await self.call("/")
        self.assertIn('src="/script.js?v=workspace1"', response.text)
        self.assertIn('href="/style.css?v=workspace1"', response.text)
        self.assertIn('src="/ai_analyzer.js?v=rc1-polish1"', response.text)
        self.assertIn('src="/process_workspace.js?v=workspace1"', response.text)

    async def test_cross_origin_and_cross_site_api_requests_rejected(self):
        for headers in [{"origin":"https://untrusted.invalid"},{"sec-fetch-site":"cross-site"},
                        {"sec-fetch-site":"same-site"}]:
            response=await self.call("/api/system",headers)
            self.assertEqual(response.status_code,403)
            self.assertEqual(response.headers["cache-control"],"no-store")
            self.assertNotIn("access-control-allow-origin",response.headers)
        response=await self.call("/api/ai/analyze",{"origin":"https://untrusted.invalid",
            "access-control-request-method":"POST","access-control-request-headers":"x-imc-intent"},method="OPTIONS")
        self.assertEqual(response.status_code,403)

    async def test_denied_loopback_and_bad_host_have_no_store(self):
        remote=await self.call("/api/system",address="192.0.2.1")
        host=await self.call("/api/system",headers={"host":"untrusted.invalid"})
        for response in [remote,host]:
            self.assertIn(response.status_code,[400,403])
            self.assertEqual(response.headers["cache-control"],"no-store")
            self.assertIn("content-security-policy",response.headers)
