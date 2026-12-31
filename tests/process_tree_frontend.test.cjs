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

test("relationship map shows actual parent and bounded direct descendants", () => {
  const run = setup();
  run(`var mapForest = buildProcessForest([
    {pid:1,ppid:0,create_time:1},
    {pid:2,ppid:1,create_time:2},
    ...Array.from({length:9},(_,i)=>({pid:i+3,ppid:2,create_time:i+3})),
    ...Array.from({length:5},(_,i)=>({pid:i+12,ppid:3,create_time:i+12}))
  ]);`);
  const first = JSON.parse(run("JSON.stringify(graphNeighborhood(mapForest,{pid:2,create_time:2},0))"));
  assert.equal(first.parent.pid,1);
  assert.equal(first.totalChildren,9);
  assert.equal(first.children.length,4);
  assert.deepEqual(first.children.map(c=>c.node.pid),[3,4,5,6]);
  assert.equal(first.children[0].totalChildren,5);
  assert.deepEqual(first.children[0].preview.map(p=>p.pid),[12,13]);
  const last = JSON.parse(run("JSON.stringify(graphNeighborhood(mapForest,{pid:2,create_time:2},99))"));
  assert.equal(last.page,2);
  assert.deepEqual(last.children.map(c=>c.node.pid),[11]);
});

test("graph refuses missing, replaced and unverified identities", () => {
  const run=setup();
  run(`var f=buildProcessForest([
    {pid:1,ppid:0,create_time:3},
    {pid:7,ppid:1,create_time:null},
    {pid:8,ppid:1,create_time:1},
    {pid:9,ppid:1,create_time:4}
  ]);`);
  assert.equal(run("graphNeighborhood(f,{pid:2,create_time:2}).state"),"missing");
  assert.equal(run("graphNeighborhood(f,{pid:1,create_time:2}).state"),"reused");
  assert.equal(run("graphNeighborhood(f,{pid:7,create_time:7}).state"),"unknown");
  assert.equal(run("graphNeighborhood(f,{pid:8,create_time:1}).parent"),null);
  assert.equal(run("graphNeighborhood(f,{pid:9,create_time:4}).parent.pid"),1);
  assert.equal(run("graphRoot(f).pid"),1);
});

test("graph root avoids unverified PID 1", () => {
  const run=setup();
  assert.equal(run(`graphRoot(buildProcessForest([
    {pid:1,ppid:0,create_time:null},
    {pid:2,ppid:1,create_time:2}
  ])).pid`),2);
  assert.equal(run("graphRoot(buildProcessForest([]))"),null);
});

test("relationship DOM builds clickable branches, pages, and blocks reused focus", () => {
  const ids=new Map();
  const document={readyState:"loading",addEventListener(){},activeElement:null};
  class Element {
    constructor(tag) {this.tag=tag;this.children=[];this.dataset={};this.listeners={};this.disabled=false;this.hidden=false;this.textContent="";}
    appendChild(child){this.children.push(child);return child;}
    replaceChildren(...children){this.children=children;}
    setAttribute(key,value){this[key]=value;}
    addEventListener(event,callback){this.listeners[event]=callback;}
    focus(){document.activeElement=this;}
    scrollIntoView(){}
    querySelectorAll(selector){
      const all=[];
      function visit(el){
        if(selector==="[data-graph-focus]" && el.dataset.graphFocus) all.push(el);
        el.children.forEach(visit);
      }
      this.children.forEach(visit);
      return all;
    }
    click(){ if(!this.disabled){this.focus();this.listeners.click?.();} }
  }
  const element=id=>{
    if(!ids.has(id)) ids.set(id,new Element("div"));
    return ids.get(id);
  };
  document.createElement=tag=>new Element(tag);
  const run=setup({document,element,setText:(id,text)=>{element(id).textContent=text;},
    selectedProcessPid:null,selectedProcessCreateTime:null});
  run(`treeData = {
    observed_at: 100,
    processes: [
      {pid:1,ppid:0,create_time:1,name:"root"},
      {pid:2,ppid:1,create_time:2,name:"terminal"},
      ...Array.from({length:6},(_,i)=>({pid:3+i,ppid:2,create_time:3+i,name:"child"+i})),
      {pid:9,ppid:3,create_time:9,name:"grandchild"}
    ]
  }; renderRelationshipGraph();`);
  const nodes=()=>element("graph-diagram").querySelectorAll("[data-graph-focus]");
  assert.deepEqual(nodes().map(e=>e.dataset.graphFocus),["1:1","2:2","3:3","4:4"]);
  nodes().find(e=>e.dataset.graphFocus==="2:2").click();
  assert.equal(run("graphFocus.pid"),2);
  assert.equal(document.activeElement.dataset.graphFocus,"2:2");
  assert.match(element("graph-page").textContent,/1–4 \/ 6/);
  assert.equal(element("graph-pagination").hidden,false);
  assert.equal(element("graph-inspect").disabled,false);
  run("graphChildPage++;renderRelationshipGraph()");
  assert.match(element("graph-page").textContent,/5–6 \/ 6/);
  assert.equal(element("graph-next").disabled,true);
  run('treeData.processes[1]={...treeData.processes[1],create_time:100};renderRelationshipGraph()');
  assert.match(element("graph-status").textContent,/PID再利用/);
  assert.equal(element("graph-inspect").disabled,true);
  assert.equal(nodes().length,0);
  run("showGraphProcess(graphRoot(buildProcessForest(treeData.processes)))");
  assert.equal(run("graphFocus.pid"),1);
  assert.match(element("graph-status").textContent,/root/);
});
