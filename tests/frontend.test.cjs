const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const fs = require("node:fs");
const path = require("node:path");

const source = fs.readFileSync(path.join(__dirname, "../script.js"), "utf8");

function environment(fetch = async () => { throw new Error("Unexpected fetch"); }, canvas = null) {
  const context = vm.createContext({
    document: { readyState: "loading", addEventListener() {}, getElementById() { return canvas; } },
    window: { devicePixelRatio: 2 },
    console, fetch, AbortController, setTimeout, clearTimeout, performance,
  });
  vm.runInContext(source, context);
  return expression => vm.runInContext(expression, context);
}

test("unknown metric not represented as zero", () => {
  const run = environment();
  assert.equal(run('metricText(null, 1, "%")'), "N/A");
  assert.equal(run('metricText(0, 1, "%")'), "0.0%");
});

test("same system snapshot is appended only once", async () => {
  const data = { cpu: null, cores: [null], memory: 10, memory_unavailable: 1,
    memory_total: 10, memory_available: 9, swap_percent: 0, swap_used: 0,
    swap_total: 0, swap_in_speed: null, swap_out_speed: null,
    disk_read_speed: null, disk_write_speed: null,
    network_download_speed: null, network_upload_speed: null,
    sampled_at: 100, sample_monotonic_ms: 1000 };
  const run = environment(async () => ({ ok: true, json: async () => data }));
  await run("updateSystem()");
  await run("updateSystem()");
  assert.equal(run("cpuHistory.length"), 1);
  assert.equal(run("cpuHistory[0]"), null);
  assert.equal(run("systemTimes.length"), 1);
});

test("process CPU uses collection time, not browser response time", () => {
  const run = environment();
  run("recordProcessCpuSample({pid:42,create_time:1,name:'demo',cpu_times:{user:1,system:0},sample_monotonic_ms:1000})");
  run("recordProcessCpuSample({pid:42,create_time:1,name:'demo',cpu_times:{user:4,system:0},sample_monotonic_ms:3000})");
  assert.equal(run("processCpuHistory[0]"), 150);
  run("recordProcessCpuSample({pid:42,create_time:2,name:'demo',cpu_times:{user:0,system:0},sample_monotonic_ms:5000})");
  assert.equal(run("processCpuHistory.length"), 0);
});

test("thread CPU/state histories track same bounded samples and exact IDs", () => {
  const run = environment();
  run(`for (let i=0; i<70; i++) {
      recordThreadCpuHistory(new Map([["9007199254740992", 0], ["9007199254740993", 1]]), i*2000);
      recordThreadStateHistory([{tid:"9007199254740992",run_state:1},{tid:"9007199254740993",run_state:3}]);
    }`);
  assert.equal(run("threadSampleTimes.length"), 60);
  assert.equal(run("threadCpuHistory.size"), 2);
  assert.equal(run('threadStateHistory.get("9007199254740993").length'), 60);
  assert.equal(run("threadSampleTimes[0]"), 20000);
});

test("403 triggers cooldown and avoids repeated helper requests", async () => {
  let calls = 0;
  const run = environment(async () => { calls++; return { ok: false, status: 403 }; });
  run("selectedProcessPid=42; selectedProcessCreateTime=1");
  await run("updateThreads()");
  await run("updateThreads()");
  assert.equal(calls, 1);
  assert.equal(run("threadUpdating"), false);
});

test("fetch has no-store and abort controller", async () => {
  let options;
  const run = environment(async (_, opts) => {
    options = opts;
    return { ok: true, status: 200, json: async () => ({}) };
  });
  await run("fetchApi('/api/system')");
  assert.equal(options.cache, "no-store");
  assert.ok(options.signal instanceof AbortSignal);
});

test("history canvases fit the content width and preserve axes on repeated draws", () => {
  const labels = [];
  const ctx = {
    textAlign: "center",
    setTransform() {}, clearRect() {}, beginPath() {}, moveTo() {}, lineTo() {},
    stroke() {}, setLineDash() {},
    fillText(text, x, y) { labels.push({text, x, y, align: this.textAlign}); },
  };
  const canvas = {
    parentElement: { clientWidth: 900 }, style: {}, clientWidth: 852,
    clientHeight: 300, width: 300, height: 150, getContext() { return ctx; },
  };
  const run = environment(undefined, canvas);
  const draw = () => run('drawHistoryChart("history-chart", [{history:[10,20],color:"blue"}], {maxValue:100,unit:"%",left:40,timestamps:[0,1000]})');
  draw();
  draw();
  assert.equal(canvas.style.width, "100%");
  assert.equal(canvas.width, 1704);
  assert.equal(canvas.height, 600);
  assert.equal(labels.filter(label => label.text === "100%").length, 2);
  assert.ok(labels.filter(label => label.text.endsWith("%")).every(label => label.align === "left" && label.x === 3));
  assert.ok(labels.filter(label => label.text === "Now").every(label => label.align === "right" && label.x === 837));
  canvas.clientWidth = 272;
  draw();
  assert.equal(canvas.width, 544);
  assert.equal(labels.at(-1).x, 257);
  assert.equal(ctx.textAlign, "left");
});
