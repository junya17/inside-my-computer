const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const path = require("node:path");
const source = fs.readFileSync(path.join(__dirname, "../syscall.js"), "utf8");
function environment(fetchApi = async () => ({ok:false,status:403})) {
  const context = vm.createContext({
    document: { readyState:"loading", hidden:false, addEventListener() {} },
    element: () => null, setText() {}, setAnalysisButton() {},
    selectionSnapshot: () => ({pid:42,createTime:123,name:"test"}),
    sameSelection: () => true, selectedLabel: () => "test", analysisError: () => "error",
    fetchApi, URLSearchParams, console,
  });
  vm.runInContext(source, context);
  vm.runInContext("const sample = (t,m,u,p=42,c=123) => ({pid:p,create_time:c,sampled_at:t/1000,sample_monotonic_ms:t,mach_calls:m,unix_calls:u,counter_bits:32});", context);
  return exp => vm.runInContext(exp, context);
}

test("monotonic rate, independent Mach and Unix, valid zero", () => {
  const run = environment();
  assert.equal(run("syscallDelta(sample(1000,2,10),sample(3500,7,30)).machRate"), 2);
  assert.equal(run("syscallDelta(sample(1000,2,10),sample(3500,7,30)).unixRate"), 8);
  assert.equal(run("syscallDelta(sample(1000,2,10),sample(3500,2,10)).unixRate"), 0);
});
test("no fabricated deltas after resets, PID reuse or invalid time", () => {
  const run = environment();
  for (const next of ["sample(2000,0,20)", "sample(2000,3,0)", "sample(1000,3,20)",
                      "sample(500,3,20)", "sample(2000,3,20,43)", "sample(2000,3,20,42,124)"])
    assert.equal(run("syscallDelta(sample(1000,2,10)," + next + ")"), null);
  assert.equal(run("syscallDelta(null,sample(2000,3,20))"), null);
});
test("history bounded, aggregate-only and missing breaks baseline", () => {
  const run = environment();
  run("for(let i=0;i<130;i++) recordSyscalls(sample(i*1000,i,i));");
  assert.equal(run("syscallHistory.length"), 120);
  assert.equal(run("Object.keys(syscallHistory[0]).sort().join(',')"), "delta,time");
  run("recordSyscalls(null); recordSyscalls(sample(140000,140,140));");
  assert.equal(run("syscallHistory.at(-1).delta"), null);
  run("clearSyscalls()");
  assert.equal(run("syscallHistory.length"), 0);
  assert.equal(run("syscallPrevious"), null);
});
test("failed query stops polling and clears baseline", async () => {
  const run = environment();
  run("syscallLive=true; recordSyscalls(sample(1000,2,3))");
  await run("loadSyscalls()");
  assert.equal(run("syscallLive"), false);
  assert.equal(run("syscallBusy"), false);
  assert.equal(run("syscallPrevious"), null);
});
test("in-flight query discarded after clearing", async () => {
  let resolve;
  const run = environment(() => new Promise(r => {resolve=r;}));
  const pending = run("loadSyscalls()");
  run("clearSyscalls()");
  resolve({ok:true,data:{pid:42,create_time:123,sampled_at:1,sample_monotonic_ms:1000,mach_calls:2,unix_calls:3,counter_bits:32}});
  await pending;
  assert.equal(run("syscallHistory.length"), 0);
  assert.equal(run("syscallData"), null);
});
test("reject malformed counters", () => {
  const run = environment();
  assert.equal(run("syscallValid(sample(1000,0,4294967295),selectionSnapshot())"), true);
  assert.equal(run("syscallValid(sample(1000,0,4294967296),selectionSnapshot())"), false);
  assert.equal(run("syscallValid(sample(1000,-1,0),selectionSnapshot())"), false);
});
