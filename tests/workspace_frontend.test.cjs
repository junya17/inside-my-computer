const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const path = require("node:path");
const source = fs.readFileSync(path.join(__dirname, "../process_workspace.js"), "utf8");
const html = fs.readFileSync(path.join(__dirname, "../index.html"), "utf8");

function setup() {
  const elements = new Map();
  const events = {};
  const node = (id) => {
    if (!elements.has(id)) elements.set(id, {
      textContent:"", disabled:false, dataset:{}, listeners:{},
      addEventListener(name, fn) { this.listeners[name] = fn; },
      click() { this.clicked = true; this.listeners.click?.(); },
      focus() { this.focused = true; },
      scrollIntoView() { this.scrolled = true; },
    });
    return elements.get(id);
  };
  const ctx = vm.createContext({
    document:{readyState:"loading",addEventListener() {}},
    window:{addEventListener(name,fn) {events[name]=fn;}},
    element:node,setText(id,value) {node(id).textContent=value;},
    selection: null, selectionSnapshot() {return ctx.selection;},
    processCpuTimes:[], processCpuHistory:[],
    regionData:null,regionBusy:false,fdData:null,fdBusy:false,networkData:null,networkBusy:false,
    syscallData:null,syscallBusy:false,syscallHistory:[],
    growthCurrent:null,growthLive:false,growthHistory:[],growthResult:{rss:"waiting",fd:"waiting"},
    evaluateGrowth(_,type) {return {state:ctx.growthResult[type]};},
    fetch() {throw Error("Workspace must not fetch");},
    setInterval() {throw Error("Workspace must not poll");},
  });
  vm.runInContext(source,ctx);
  const run=expression=>vm.runInContext(expression,ctx);
  run("initializeProcessWorkspace()");
  const select=(pid=42, createTime=123, version=1, name="demo")=>{
    ctx.selection={pid,createTime,version,name}; events["imc-selection-changed"]();
  };
  const data=(fields={})=>({pid:42,create_time:123,sampled_at:100,...fields});
  return {run,ctx,node,select,data};
}

test("workspace starts empty and all eight targets exist exactly once",()=>{
  const {run,node}=setup();
  const targets=JSON.parse(run("JSON.stringify(WORKSPACE_TARGETS)"));
  for (const [key,id] of Object.entries(targets)) {
    assert.equal(node("workspace-"+key).disabled,true);
    assert.equal(node("workspace-"+key+"-value").textContent,"—");
    assert.equal(html.split('id="'+id+'"').length,2);
    assert.equal(html.split('id="workspace-'+key+'"').length,2);
  }
});

test("same selected identity, real zero and CPU warm-up remain distinct",()=>{
  const {run,ctx,node,select,data}=setup();
  select(42,123,1,"<img onerror=bad()>"); // textContent only
  assert.equal(node("workspace-name").textContent,"<img onerror=bad()>");
  ctx.detail=data({sample_monotonic_ms:500,rss_mib:0,threads:0,status:"sleeping"});
  run("captureWorkspaceDetail(detail)");
  assert.equal(node("workspace-memory-value").textContent,"0.0 MiB RSS");
  assert.equal(node("workspace-threads-value").textContent,"0 threads");
  assert.equal(node("workspace-cpu-value").textContent,"—");
  ctx.processCpuTimes=[500];ctx.processCpuHistory=[0];
  run("captureWorkspaceDetail(detail)");
  assert.equal(node("workspace-cpu-value").textContent,"0.0%");
  ctx.detail={...ctx.detail,sample_monotonic_ms:600};
  run("captureWorkspaceDetail(detail)");
  assert.equal(node("workspace-cpu-value").textContent,"—");
  run("clearWorkspaceDetail(true)");
  assert.equal(node("workspace-memory-value").textContent,"—");
  assert.match(node("workspace-status").textContent,/取得不可/);
});

test("old detail and old helper results never appear after PID reuse or selection change",()=>{
  const {run,ctx,node,select,data}=setup();
  select();
  ctx.detail=data({sample_monotonic_ms:500,rss_mib:23,threads:8,status:"running"});
  ctx.fdData=data({observed_count:6,possibly_truncated:false});
  run("captureWorkspaceDetail(detail)");
  assert.equal(node("workspace-fd-value").textContent,"6 FD");
  select(42,456,2,"replacement");
  run("captureWorkspaceDetail(detail); refreshProcessWorkspace()");
  assert.equal(node("workspace-fd-value").textContent,"—");
  assert.equal(node("workspace-memory-value").textContent,"—");
  assert.equal(node("workspace-name").textContent,"replacement");
  ctx.selection=null;run("refreshProcessWorkspace()");
  assert.equal(node("workspace-fd").disabled,true);
});

test("manual observations show timestamp, partial FD and sockets, and baseline versus rate",()=>{
  const {run,ctx,node,select,data}=setup();
  select();
  ctx.fdData=data({observed_count:4096,possibly_truncated:true});
  ctx.networkData=data({socket_count:0,possibly_truncated:true});
  ctx.syscallData=data({});
  run("refreshProcessWorkspace()");
  assert.equal(node("workspace-fd-value").textContent,"≥ 4096 FD");
  assert.match(node("workspace-fd-meta").textContent,/観測/);
  assert.equal(node("workspace-network-value").textContent,"0 sockets");
  assert.match(node("workspace-network-meta").textContent,/部分取得/);
  assert.equal(node("workspace-syscall-value").textContent,"基準値・差分なし");
  ctx.syscallHistory=[{delta:{machRate:0,unixRate:11.3}}];
  run("refreshProcessWorkspace()");
  assert.equal(node("workspace-syscall-value").textContent,"M 0.0 / U 11.3");
  ctx.fdBusy=true;run("refreshProcessWorkspace()");
  assert.equal(node("workspace-fd-value").textContent,"—");
  assert.equal(node("workspace-fd-meta").textContent,"取得中");
  ctx.fdBusy=false;ctx.fdData=null;run("refreshProcessWorkspace()");
  assert.match(node("workspace-fd-meta").textContent,/取得不可/);
});

test("resource growth never treats unavailable FD as no candidate",()=>{
  const {run,ctx,node,select,data}=setup();
  select();
  ctx.growthCurrent=data({fd_status:"restricted"});
  ctx.growthResult={rss:"not_detected",fd:"not_detected"};
  run("refreshProcessWorkspace()");
  assert.equal(node("workspace-growth-value").textContent,"観測不足・一部取得不可");
  ctx.growthResult.rss="candidate";run("refreshProcessWorkspace()");
  assert.equal(node("workspace-growth-value").textContent,"RSS 候補");
  assert.equal(node("workspace-growth").dataset.state,"candidate");
});

test("navigation focuses and scrolls fixed sections without starting capture",()=>{
  const {node,select}=setup();
  node("workspace-memory").click();
  assert.equal(node("memory-map-inspector").focused,undefined);
  select();
  node("workspace-memory").click();
  assert.equal(node("memory-map-inspector").focused,true);
  assert.equal(node("memory-map-inspector").scrolled,true);
  node("graph-selection").disabled=true;
  node("workspace-relationship").click();
  assert.equal(node("process-tree").scrolled,true);
  assert.equal(node("graph-selection").clicked,undefined);
  node("graph-selection").disabled=false;
  node("workspace-relationship").click();
  assert.equal(node("graph-selection").clicked,true);
});
