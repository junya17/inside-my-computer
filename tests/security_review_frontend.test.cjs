const test=require("node:test");
const assert=require("node:assert/strict");
const vm=require("node:vm");
const fs=require("node:fs");
const path=require("node:path");
const source=fs.readFileSync(path.join(__dirname,"../security_review.js"),"utf8");
function environment(fetchApi=async()=>({ok:false,status:403})) {
  const context=vm.createContext({
    document:{readyState:"loading",hidden:false,addEventListener(){}},
    element:()=>null,setText(){},
    selectionSnapshot:()=>({pid:42,createTime:123}),sameSelection:()=>true,
    selectedLabel:()=>"test",analysisError:()=>"error",fetchApi,URLSearchParams,console
  });
  vm.runInContext(source,context);
  vm.runInContext(`const p=(pid,created,name="test",ppid=1)=>({pid,create_time:created,name,ppid});
    const proc=(time,rows)=>reviewProcessSnapshot({sample_monotonic_ms:time,sampled_at:time/1000,processes:rows,process_count:rows.length});
    const endpoint=(address="8.8.8.8",port=443)=>({kind:"global_remote",protocol:"TCP",scope:"global_unicast",address,port});
    const net=(time,rows,partial=false)=>reviewNetworkSnapshot({pid:42,create_time:123,sampled_at:time/1000,sample_monotonic_ms:time,observations:rows,possibly_truncated:partial,socket_count:rows.length,enumerated_count:rows.length},selectionSnapshot());`,context);
  return expression=>vm.runInContext(expression,context);
}
test("new process and PID reuse are informational; name and parent change candidates",()=>{
  const run=environment();
  run('const events=reviewProcessChanges(proc(1000,[p(1,1),p(2,2),p(3,3),p(4,null),p(5,5,null,null)]),proc(6000,[p(1,1,"changed",10),p(2,20),p(3,3),p(4,4),p(5,5),p(6,6)]));');
  assert.equal(run("events.map(x=>x.kind).join(',')"),"name_changed,parent_changed,pid_reused,new_process");
  assert.equal(run("events.filter(x=>x.candidate).length"),2);
});
test("unknown identity is not a false appearance or change",()=>{
  const run=environment();
  assert.equal(run('reviewProcessChanges(proc(1000,[p(1,null),p(2,2)]),proc(6000,[p(1,1),p(2,null),p(3,null)])).length'),0);
});
test("network baseline first, changes only for new endpoint, not repeated snapshots",()=>{
  const run=environment();
  run('reviewObserve("network",net(1000,[endpoint()]));');
  assert.equal(run("reviewEvents.length"),0);
  run('reviewObserve("network",net(6000,[endpoint(),endpoint("1.1.1.1")]));');
  assert.equal(run("reviewEvents.length"),1);
  run('reviewObserve("network",net(6000,[endpoint(),endpoint("1.1.1.1")])); reviewObserve("network",net(11000,[endpoint(),endpoint("1.1.1.1")]));');
  assert.equal(run("reviewEvents.length"),1);
});
test("partial and excessive gap reset baseline; gaps do not fabricate events",()=>{
  const run=environment();
  run('reviewObserve("network",net(1000,[endpoint()])); reviewObserve("network",net(6000,[],true)); reviewObserve("network",net(11000,[endpoint("1.1.1.1")])); reviewObserve("network",net(40000,[endpoint("8.8.4.4")]));');
  assert.equal(run("reviewEvents.length"),0);
});
test("process stale gap and identical cached timestamp do not create events",()=>{
  const run=environment();
  run('reviewObserve("process",proc(1000,[p(1,1)])); reviewObserve("process",proc(1000,[p(1,1)])); reviewObserve("process",proc(30000,[p(2,2)]));');
  assert.equal(run("reviewEvents.length"),0);
});
test("history bounded, clear resets both observers",()=>{
  const run=environment();
  run('appendReviewEvents(Array.from({length:250},(_,i)=>({source:"network",pid:i})));');
  assert.equal(run("reviewEvents.length"),200);
  assert.equal(run("reviewDropped"),50);
  run("clearReview()");
  assert.equal(run("reviewEvents.length"),0);
  assert.equal(run("reviewDropped"),0);
});
test("reject malformed snapshots and oversized or duplicate records",()=>{
  const run=environment();
  assert.throws(()=>run('proc(1000,[p(1,1),p(1,1)])'));
  assert.throws(()=>run('net(1000,[endpoint(),endpoint()])'));
  assert.throws(()=>run('net(1000,[endpoint("8.8.8.8",65536)])'));
  assert.throws(()=>run('net(1000,[{...endpoint(),scope:"loopback"}])'));
});
test("in-flight response ignored after stopped observer",async()=>{
  let resolve;
  const run=environment(()=>new Promise(r=>resolve=r));
  const pending=run('reviewState.network.live=true;loadReview("network")');
  run('stopReview("network")');
  resolve({ok:true,data:{pid:42,create_time:123,sampled_at:1,sample_monotonic_ms:1000,observations:[],possibly_truncated:false,socket_count:0,enumerated_count:0}});
  await pending;
  assert.equal(run("reviewState.network.current"),null);
  assert.equal(run("reviewEvents.length"),0);
});
test("failure stops observer and discards comparison baseline",async()=>{
  const run=environment();
  run('reviewState.process.live=true;reviewObserve("process",proc(1000,[p(1,1)]));');
  await run('loadReview("process")');
  assert.equal(run("reviewState.process.live"),false);
  assert.equal(run("reviewState.process.previous"),null);
});
