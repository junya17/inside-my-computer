const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const path = require("node:path");
const source = fs.readFileSync(path.join(__dirname, "../history.js"), "utf8");

function environment() {
  const nodes = new Map();
  const element = id => {
    if (!nodes.has(id)) nodes.set(id, { disabled: false, value: "", textContent: "", dataset: {} });
    if (id.endsWith("-chart")) return null;
    return nodes.get(id);
  };
  let timerCallback = null;
  const context = vm.createContext({
    document: { readyState: "loading", addEventListener() {} },
    element, setText: (id, text) => { element(id).textContent = text; },
    setInterval: callback => { timerCallback = callback; return 1; },
    clearInterval: () => { timerCallback = null; },
    fetchApi: async () => ({ ok: false }),
    URLSearchParams, console,
  });
  vm.runInContext(source, context);
  return { run: expression => vm.runInContext(expression, context),
    element, tick: () => timerCallback?.(), playing: () => timerCallback !== null };
}

test("break lines across missing samples, not zero values", () => {
  const { run } = environment();
  const json = run(`JSON.stringify(recordedSegments([
    {timestamp:1,sample_count:1,cpu:0}, {timestamp:2,sample_count:0,cpu:null},
    {timestamp:3,sample_count:1,cpu:10}, {timestamp:4,sample_count:1,cpu:null},
    {timestamp:5,sample_count:1,cpu:20}], "cpu"))`);
  assert.deepEqual(JSON.parse(json), [
    [{timestamp:1,value:0}], [{timestamp:3,value:10}], [{timestamp:5,value:20}]
  ]);
});

test("replay begins at first observation and stops at end", () => {
  const env = environment();
  env.run(`installRecordedData({sample_count:2,points:[
    {start:1,end:2,timestamp:1.5,sample_count:0},
    {start:2,end:3,timestamp:2.5,sample_count:1,cpu:0,cpu_peak:0},
    {start:3,end:4,timestamp:3.5,sample_count:0},
    {start:4,end:5,timestamp:4.5,sample_count:1,cpu:50,cpu_peak:80}
  ]})`);
  assert.equal(env.run("recordedIndex"), 3);
  env.run("toggleRecordedPlayback()");
  assert.equal(env.run("recordedIndex"), 1);
  assert.equal(env.element("recorded-cpu").textContent, "0.0% / 0.0%");
  env.tick();
  assert.match(env.element("recorded-point-time").textContent, /欠測/);
  assert.equal(env.element("recorded-cpu").textContent, "N/A / N/A");
  env.tick(); env.tick();
  assert.equal(env.playing(), false);
});

test("no history disables replay and scrub controls", () => {
  const env = environment();
  env.run("installRecordedData({sample_count:0,points:[]})");
  assert.equal(env.element("recorded-slider").disabled, true);
  assert.equal(env.element("recorded-play").disabled, true);
});
