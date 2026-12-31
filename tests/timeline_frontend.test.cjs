const test=require("node:test");
const assert=require("node:assert/strict");
const vm=require("node:vm");
const fs=require("node:fs");
const path=require("node:path");
const source=fs.readFileSync(path.join(__dirname,"../timeline.js"),"utf8");
function environment(fetchApi=async()=>({ok:false,status:503})) {
  const context=vm.createContext({
    document:{readyState:"loading",hidden:false,addEventListener(){}},
    element:()=>null,setText(){},setAnalysisButton(){},fetchApi,URLSearchParams,console,
    reviewEvents:[],growthTimelineEvents:[]
  });
  vm.runInContext(source,context);
  vm.runInContext(`const point=(start,end,count=1,cpu=10)=>({start,end,sample_count:count,cpu,memory:20,
    disk_read_speed:0,disk_write_speed:1,network_download_speed:0,network_upload_speed:1});
    const history=(points)=>({start:points[0].start,end:points.at(-1).end,
      bucket_seconds:10,points,sample_count:points.reduce((n,p)=>n+p.sample_count,0)});`,context);
  return expression=>vm.runInContext(expression,context);
}
test("half-open range, exact boundaries and event-only fallback",()=>{
  const run=environment();
  assert.equal(run("timelineBucketIndex([{start:0,end:10},{start:10,end:20}],10)"),1);
  assert.equal(run("timelineBucketIndex([{start:0,end:10}],10)"),-1);
  assert.equal(run("timelineBucketIndex([{start:0,end:10}],-1)"),-1);
  assert.equal(run("timelineBuckets(100,1000).length"),300);
  assert.equal(run("timelineBuckets(100,1000).at(-1).end"),1000);
  assert.equal(run("timelineBuckets(100,1000).every(p=>p.sample_count===0)"),true);
});
test("system history validates shape; missing metrics never become zero or bridged",()=>{
  const run=environment();
  run("const points=timelineHistory(history([point(0,10),point(10,20,0),point(20,30,1,0)]),0,30).points;");
  assert.equal(run("points[1].cpu"),null);
  assert.equal(run("points[2].cpu"),0);
  assert.equal(run('timelineSegments(points,"cpu").length'),2);
  assert.throws(()=>run("timelineHistory(history([point(0,10),point(11,20)]),0,20)"));
  assert.throws(()=>run("timelineHistory(history([point(0,10,1,101)]),0,10)"));
  assert.throws(()=>run("timelineHistory({...history([point(0,10)]),sample_count:2},0,10)"));
});
test("process lifecycle, review candidates and growth detection share ordered time axis",()=>{
  const run=environment();
  run(`const events=timelineEvents({events:[{kind:"appeared",observed_at:15,pid:1,create_time:10,name:"p"},
      {kind:"disappeared",observed_at:30,pid:1,create_time:10,name:"p"}]},
    [{kind:"new_process",candidate:false,wall:15,pid:1,created:10,evidence:"duplicate"},
     {kind:"global_remote",candidate:true,wall:18,pid:1,created:10,evidence:"public endpoint"}],
    [{kind:"rss",wall:20,pid:1,created:10,delta:16*1024**2,span:35}],10,30);`);
  assert.equal(run("events.map(e=>e.source).join(',')"),"process,security,growth");
  assert.equal(run("events[2].wall"),20);
  assert.equal(run("events[2].created"),10);
});
test("latest event can extend cursor beyond last saved system sample",()=>{
  const run=environment();
  assert.equal(run("timelineLastIndex([{start:0,end:10,sample_count:1},{start:10,end:20,sample_count:0}],[{wall:15}])"),1);
});
test("failed system history retains lifecycle events and explicit zero sample count",async()=>{
  const run=environment(async url=>{
    if(url.startsWith("/api/history"))return {ok:false,status:503};
    return {ok:true,data:{events:[{kind:"appeared",observed_at:Date.now()/1000-10,pid:42,create_time:123,name:"test"}]}};
  });
  await run("loadTimeline()");
  assert.equal(run("timelineData.events.length"),1);
  assert.equal(run("timelineData.points.every(p=>p.sample_count===0)"),true);
});
test("reset invalidates in-flight result, including copied private endpoint history",async()=>{
  const resolvers=[];
  const run=environment(()=>new Promise(r=>resolvers.push(r)));
  const pending=run("loadTimeline()");
  run("resetTimeline()");
  for(const resolve of resolvers)resolve({ok:false,status:503});
  await pending;
  assert.equal(run("timelineData"),null);
  assert.equal(run("timelinePlayback"),null);
});
