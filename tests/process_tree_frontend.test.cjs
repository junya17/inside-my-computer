const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const path = require("node:path");
const source = fs.readFileSync(path.join(__dirname, "../process_tree.js"), "utf8");
function setup(extra = {}) {
  const context = vm.createContext({
    document: {readyState: "loading", addEventListener() {}},
    ...extra,
  });
  vm.runInContext(source, context);
  return exp => vm.runInContext(exp, context);
}

test("forest derives parent hierarchy and safe roots", () => {
  const run = setup();
  const result = run(`JSON.stringify(flattenProcessForest(buildProcessForest([
    {pid:3,ppid:2,name:"child",create_time:3},
    {pid:2,ppid:1,name:"parent",create_time:2},
    {pid:1,ppid:0,name:"root",create_time:1},
    {pid:4,ppid:7,name:"missing",create_time:4},
    {pid:5,ppid:2,name:"old",create_time:1},
    {pid:6,ppid:1,name:"unknown",create_time:null}
  ]),new Set()).map(x=>[x.row.pid,x.depth,x.linked]))`);
  assert.deepEqual(JSON.parse(result), [[1,0,false],[2,1,true],[3,2,true],[4,0,false],[5,0,false],[6,0,false]]);
});

test("collapse and search reveal matching descendants with ancestors", () => {
  const run = setup();
  run(`var forest = buildProcessForest([
    {pid:1,ppid:0,name:"root",create_time:1},
    {pid:2,ppid:1,name:"child",create_time:2},
    {pid:3,ppid:2,name:"python",create_time:3},
    {pid:4,ppid:1,name:"other",create_time:4}
  ]); var folded = new Set(["1:1"]);`);
  assert.deepEqual(JSON.parse(run('JSON.stringify(flattenProcessForest(forest, folded).map(x=>x.row.pid))')), [1]);
  assert.deepEqual(JSON.parse(run('JSON.stringify(flattenProcessForest(forest, folded, "PYTHON").map(x=>x.row.pid))')), [1,2,3]);
});

test("cycle and self-parent do not loop", () => {
  const run = setup();
  const result = run(`JSON.stringify(flattenProcessForest(buildProcessForest([
    {pid:1,ppid:2,create_time:1},{pid:2,ppid:1,create_time:1},
    {pid:3,ppid:3,create_time:1}
  ]), new Set()).map(x=>x.row.pid).sort())`);
  assert.deepEqual(JSON.parse(result), [1,2,3]);
});

test("deep hierarchy is iterative", () => {
  const run = setup();
  assert.equal(run(`flattenProcessForest(buildProcessForest(Array.from({length:8192},
    (_,i)=>({pid:i+1,ppid:i,create_time:i}))),new Set()).at(-1).depth`), 8191);
});

test("reject a reused PID before selecting process", async () => {
  const messages = [];
  let selected = false;
  const run = setup({
    setText: (_,msg)=>messages.push(msg), processSelectionVersion: 1,
    fetchApi: async ()=>({ok:true,data:{pid:42,create_time:99}}),
    selectProcess: ()=>{ selected=true; }
  });
  await run("inspectTreeProcess({pid:42,create_time:10,name:'old'})");
  assert.equal(selected,false);
  assert.match(messages.at(-1), /確認できません/);
});

test("ignore pending selection after another inspector selection", async () => {
  let resolve, selected = false;
  const run = setup({
    setText(){}, processSelectionVersion: 1,
    fetchApi: ()=>new Promise(r=>{resolve=r;}),
    selectProcess: ()=>{selected=true;}
  });
  const pending = run("inspectTreeProcess({pid:42,create_time:10,name:'old'})");
  run("processSelectionVersion++");
  resolve({ok:true,data:{pid:42,create_time:10}});
  await pending;
  assert.equal(selected,false);
});

test("paused auto-refresh does not make a request", async () => {
  let requests=0;
  const run=setup({fetchApi:async()=>{requests++;}});
  run("treeRunning=false");
  await run("refreshProcessTree()");
  assert.equal(requests,0);
});
