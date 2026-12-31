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
