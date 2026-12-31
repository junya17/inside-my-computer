const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const path = require("node:path");
const source = fs.readFileSync(path.join(__dirname, "../analysis.js"), "utf8");
function environment(fetchApi = async () => ({ok:false,status:403})) {
  const context = vm.createContext({
    document: { readyState: "loading", addEventListener() {} },
    element: () => null, setText() {}, fetchApi, URLSearchParams,
    selectedProcessPid: 42, selectedProcessCreateTime: 123, selectedProcessName: "test",
    processSelectionVersion: 1, console,
  });
  vm.runInContext(source, context);
  return exp => vm.runInContext(exp, context);
}

test("exact large sizes and IPv6 endpoint display", () => {
  const run = environment();
  assert.equal(run('bytesLabel("9007199254740993")'), "8.00 PiB");
  assert.equal(run('addressLabel({address:"::1",port:443})'), "[::1]:443");
  assert.equal(run("addressLabel(null)"), "—");
});

test("permissions and socket filters", () => {
  const run = environment();
  assert.equal(run('regionMatches({rwx:"rw-"},"wx")'), false);
  assert.equal(run('regionMatches({rwx:"rwx"},"wx")'), true);
  assert.equal(run('socketMatches({protocol:"TCP",state:"LISTEN"},"LISTEN")'), true);
});

test("ignore old analysis result after selection changes", async () => {
  let resolve;
  const run = environment(() => new Promise(r => { resolve = r; }));
  const pending = run("loadRegions()");
  run("selectedProcessPid=43; selectedProcessCreateTime=124; processSelectionVersion++; resetAnalysisSelection()");
  resolve({ok:true,data:{pid:42,create_time:123}});
  await pending;
  assert.equal(run("regionData"), null);
  assert.equal(run("regionBusy"), false);
});

test("failed network request clears data and releases busy state", async () => {
  const run = environment();
  await run("loadNetwork()");
  assert.equal(run("networkData"), null);
  assert.equal(run("networkBusy"), false);
});

test("FD history stores only aggregate fields, with partial and failed observations missing", () => {
  const run = environment();
  const point = JSON.parse(run('JSON.stringify(fdHistoryPoint({sampled_at:123,fd_count:2,possibly_truncated:false,type_counts:{SOCKET:2},descriptors:[{fd:7,path:"secret"}],name:"secret"}))'));
  assert.deepEqual(point,{sampled_at:123,count:2,vnode:0,socket:2,pipe:0});
  assert.equal(run('fdHistoryPoint({sampled_at:123,fd_count:null,possibly_truncated:true,type_counts:{PIPE:4096}}).count'),null);
  assert.equal(run('fdHistoryPoint(null,123).count'),null);
  run('for(let i=0;i<130;i++) recordFdHistory(null)');
  assert.equal(run("fdHistory.length"),120);
  run("resetAnalysisSelection()");
  assert.equal(run("fdHistory.length"),0);
});

test("FD late response cannot update another selected process or history", async () => {
  let resolve;
  const run=environment(()=>new Promise(r=>{resolve=r;}));
  const pending=run("loadFds()");
  run("selectedProcessPid=43; selectedProcessCreateTime=124; processSelectionVersion++; resetAnalysisSelection()");
  resolve({ok:true,data:{pid:42,create_time:123,fd_count:1,type_counts:{PIPE:1}}});
  await pending;
  assert.equal(run("fdData"),null);
  assert.equal(run("fdHistory.length"),0);
  assert.equal(run("fdBusy"),false);
});

test("FD failed automatic query stops recording and retains a missing count", async () => {
  const run=environment();
  run("setFdLive(true)");
  await run("loadFds()");
  assert.equal(run("fdLive"),false);
  assert.equal(run("fdHistory.at(-1).count"),null);
  assert.equal(run("fdBusy"),false);
});
