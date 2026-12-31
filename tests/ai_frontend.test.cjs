const test=require("node:test");
const assert=require("node:assert/strict");
const vm=require("node:vm");
const fs=require("node:fs");
const path=require("node:path");
const source=fs.readFileSync(path.join(__dirname,"../ai_analyzer.js"),"utf8");
function environment(fetch=async()=>{throw Error("unexpected");}){
  const nodes=new Map();
  const get=id=>{if(!nodes.has(id))nodes.set(id,{value:id==="ai-model"?"qwen2.5:3b":"",checked:false,disabled:false,hidden:true,replaceChildren(){}});return nodes.get(id);};
  const context=vm.createContext({document:{readyState:"loading",addEventListener(){}},
    element:get,setText(id,value){get(id).textContent=value;},setAnalysisButton(id,disabled){get(id).disabled=disabled;},
    fetch,URLSearchParams,AbortController,setTimeout,clearTimeout,console});
  vm.runInContext(source,context);
  vm.runInContext(`const points=Array.from({length:8},(_,i)=>({start:1000+i*5,end:1005+i*5,
      sample_count:1,cpu:10,ram:60,memory:60,disk_read_speed:0,disk_write_speed:0,
      network_download_speed:0,network_upload_speed:0}));
    const data={points,historyAvailable:true,lifecycleAvailable:true,
      events:[{source:"security",kind:"global_remote",pid:42,created:123,wall:1015,evidence:"private 8.8.8.8"},
      {source:"growth",kind:"rss",pid:42,wall:1020,created:123,evidence:"private-name"}]};`,context);
  return exp=>vm.runInContext(exp,context);
}
test("only bounded relative aggregate fields; no names, PID, times or addresses",()=>{
  const run=environment();
  assert.equal(run("buildAiEvidence(data,3).buckets.length"),5);
  assert.equal(run("buildAiEvidence(data,0).buckets.length"),3);
  assert.equal(run("buildAiEvidence(data,3).buckets[2].global_remote"),1);
  assert.equal(run("buildAiEvidence(data,3).buckets[3].rss_growth"),1);
  const output=run("JSON.stringify(buildAiEvidence(data,3))");
  for(const secret of ["private","8.8.8.8","pid\":42","created","1015","wall"])assert.ok(!output.includes(secret));
});
test("missing sources are not zero and valid zero is preserved",()=>{
  const run=environment();
  assert.equal(run("buildAiEvidence({...data,historyAvailable:false,lifecycleAvailable:false},0).buckets[0].cpu"),null);
  assert.equal(run("buildAiEvidence({...data,lifecycleAvailable:false},0).buckets[0].appeared"),null);
  assert.equal(run("buildAiEvidence(data,0).buckets[0].network_rx"),0);
});
test("no request without explicit consent; clearing invalidates preview",async()=>{
  let calls=0;const run=environment(async()=>{calls++;return {ok:false,status:503};});
  run("aiEvidence=buildAiEvidence(data,3)");
  await run("runAi()");
  assert.equal(calls,0);
  run('element("ai-consent").checked=true');
  await run("runAi()");
  assert.equal(calls,1);
  assert.equal(run('element("ai-consent").checked'),false);
  run("clearAi()");
  assert.equal(run("aiEvidence"),null);
});
test("fixed endpoint and custom header; late response discarded",async()=>{
  let resolve,call;
  const run=environment((url,options)=>{call={url,options};return new Promise(r=>resolve=r);});
  run('aiEvidence=buildAiEvidence(data,3);element("ai-consent").checked=true');
  const pending=run("runAi()");
  assert.equal(call.url,"/api/ai/analyze");
  assert.equal(call.options.headers["X-IMC-Intent"],"local-analysis");
  assert.equal(JSON.parse(call.options.body).model,"qwen2.5:3b");
  run("clearAi()");
  resolve({ok:true,json:async()=>{throw Error("must not be read");}});
  await pending;
  assert.equal(run("aiEvidence"),null);
});

test("observation rows show real aggregate values, unknowns and candidate counts",()=>{
  const run=environment();
  const rows=JSON.parse(run("JSON.stringify(aiObservationRows(buildAiEvidence(data,3)))"));
  assert.equal(rows.length,5);
  assert.ok(rows[2].includes("選択区間"));
  assert.ok(rows[2].includes("CPU 10.0% / RAM 60.0%"));
  assert.ok(rows[3].includes("RSS/FD増加候補 1/0"));
  const missing=run("aiObservationRows(buildAiEvidence({...data,historyAvailable:false,lifecycleAvailable:false},0))[0]");
  assert.ok(missing.includes("CPU 未取得 / RAM 未取得"));
  assert.ok(missing.includes("出現/消失 未取得/未取得"));
  assert.ok(!rows.join("").includes("private"));
});
