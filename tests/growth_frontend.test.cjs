const test=require("node:test");
const assert=require("node:assert/strict");
const vm=require("node:vm");
const fs=require("node:fs");
const path=require("node:path");
const source=fs.readFileSync(path.join(__dirname,"../growth.js"),"utf8");
function environment(fetchApi=async()=>({ok:false,status:403})) {
  const context=vm.createContext({
    document:{readyState:"loading",hidden:false,addEventListener(){}},
    element:()=>null,setText(){},setAnalysisButton(){},
    selectionSnapshot:()=>({pid:42,createTime:123}),sameSelection:()=>true,
    selectedLabel:()=>"test",analysisError:()=>"error",fetchApi,URLSearchParams,console
  });
  vm.runInContext(source,context);
  vm.runInContext(`const samples=(values,kind="fd",interval=5000)=>values.map((value,i)=>({[kind]:{value,time:i*interval}}));
    const sample=(i,fd=10)=>({pid:42,create_time:123,sampled_at:i,rss_bytes:i*1024**2,
      vms_bytes:1024**3,rss_monotonic_ms:i*5000,fd_count:fd,fd_monotonic_ms:i*5000,fd_status:"ok"});`,context);
  return expression=>vm.runInContext(expression,context);
}
test("sustained FD and RSS growth detected",()=>{
  const run=environment();
  assert.equal(run('evaluateGrowth(samples([0,2,4,6,8,10,12,14]),"fd").state'),"candidate");
  assert.equal(run('evaluateGrowth(samples([0,4,8,12,16,20,24,28].map(x=>x*1024**2),"rss"),"rss").state'),"candidate");
});
test("flat, one jump, oscillating and insufficient histories do not qualify",()=>{
  const run=environment();
  for(const values of ["[10,10,10,10,10,10,10]","[1,1,1,50,50,50,50]","[0,30,0,40,0,50,0,60]"])
    assert.equal(run('evaluateGrowth(samples('+values+'),"fd").state'),"not_detected");
  assert.equal(run('evaluateGrowth(samples([0,2,4,6,8,10]),"fd").state'),"waiting");
  assert.equal(run('evaluateGrowth(samples([0,2,4,6,8,10,12], "fd", 1000),"fd").state'),"waiting");
});
test("gap or nonmonotonic time breaks the candidate window",()=>{
  const run=environment();
  assert.equal(run('evaluateGrowth(samples([0,2,4,6,8,10,12], "fd",20000),"fd").state'),"waiting");
  assert.equal(run('evaluateGrowth([...samples([0,2,4,6,8,10,12]),{fd:null},{fd:{value:100,time:40000}}],"fd").samples'),1);
  assert.equal(run('evaluateGrowth([...samples([0,2,4,6,8,10,12]),{fd:{value:100,time:10}}],"fd").samples'),1);
});
test("independent missing FD data and bounded aggregate history",()=>{
  const run=environment();
  run('for(let i=0;i<135;i++) recordGrowth(sample(i));');
  assert.equal(run("growthHistory.length"),120);
  run('recordGrowth({...sample(136),fd_status:"truncated",fd_count:null,fd_monotonic_ms:null});');
  assert.equal(run("growthHistory.at(-1).fd"),null);
  assert.equal(run('evaluateGrowth(growthHistory,"rss").samples'),12);
  assert.equal(run('evaluateGrowth(growthHistory,"fd").samples'),0);
  assert.equal(run("Object.keys(growthHistory[0]).sort().join(',')"),"fd,rss");
});
test("partial validation and zero counts",()=>{
  const run=environment();
  assert.equal(run("growthValid(sample(1,0),selectionSnapshot())"),true);
  assert.equal(run('growthValid({...sample(1),fd_status:"truncated",fd_count:null,fd_monotonic_ms:null},selectionSnapshot())'),true);
  assert.equal(run('growthValid({...sample(1),fd_status:"truncated"},selectionSnapshot())'),false);
  assert.equal(run("growthValid(sample(1,4096),selectionSnapshot())"),false);
});
test("pending request cannot repopulate cleared or switched selection",async()=>{
  let resolve;
  const run=environment(()=>new Promise(r=>resolve=r));
  const pending=run("growthLive=true; loadGrowth()");
  run("stopGrowth({clear:true})");
  resolve({ok:true,data:{pid:42,create_time:123,sampled_at:1,rss_bytes:1,vms_bytes:2,rss_monotonic_ms:1000,fd_count:0,fd_monotonic_ms:1000,fd_status:"ok"}});
  await pending;
  assert.equal(run("growthHistory.length"),0);
  assert.equal(run("growthCurrent"),null);
});
test("failure stops polling and marks a break",async()=>{
  const run=environment();
  run("growthLive=true; recordGrowth(sample(1))");
  await run("loadGrowth()");
  assert.equal(run("growthLive"),false);
  assert.equal(run("growthHistory.at(-1).rss"),null);
  assert.equal(run("growthBusy"),false);
});

test("timeline records candidate onset once, breaks on missing, clears with target",()=>{
  const run=environment();
  run('for(let i=0;i<10;i++)recordGrowth(sample(i,i*3));');
  assert.equal(run('growthTimelineEvents.filter(e=>e.kind==="fd").length'),1);
  assert.equal(run('growthTimelineEvents[0].pid'),42);
  assert.equal(run('growthTimelineEvents[0].created'),123);
  run('recordGrowth(null);for(let i=20;i<30;i++)recordGrowth(sample(i,i*3));');
  assert.equal(run('growthTimelineEvents.filter(e=>e.kind==="fd").length'),2);
  run('stopGrowth({clear:true});');
  assert.equal(run('growthTimelineEvents.length'),0);
});
