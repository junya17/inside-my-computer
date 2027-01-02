"use strict";

const GROWTH_HISTORY_LIMIT = 120;
const GROWTH_WINDOW = 12;
const GROWTH_MAX_GAP = 15000;
const GROWTH_RULES = {rss: 16 * 1024**2, fd: 8};
let growthHistory = [];
let growthLive = false;
let growthBusy = false;
let growthRequest = 0;
let growthCurrent = null;
let growthTimelineEvents = [];
let growthTimelineActive = {rss:false,fd:false};

function growthInteger(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function growthValid(d, selection) {
  return d && d.pid === selection.pid && d.create_time === selection.createTime &&
    Number.isFinite(d.sampled_at) && Number.isFinite(d.rss_monotonic_ms) &&
    growthInteger(d.rss_bytes) && growthInteger(d.vms_bytes) &&
    (d.fd_status === "ok" ?
      growthInteger(d.fd_count) && d.fd_count < 4096 && Number.isFinite(d.fd_monotonic_ms) :
      ["restricted", "unavailable", "timeout", "failed", "truncated"].includes(d.fd_status) &&
      d.fd_count === null && d.fd_monotonic_ms === null);
}

function growthMedian3(values) {
  return [...values].sort((a,b) => a-b)[1];
}

// Only a consecutive, sufficiently long window of valid observations is usable.
function evaluateGrowth(history, kind) {
  const samples = [];
  for (let i = history.length - 1; i >= 0 && samples.length < GROWTH_WINDOW; i--) {
    const point = history[i]?.[kind];
    if (!point || !growthInteger(point.value) || !Number.isFinite(point.time)) break;
    if (samples.length) {
      const gap = samples[0].time - point.time;
      if (gap <= 0 || gap > GROWTH_MAX_GAP) break;
    }
    samples.unshift(point);
  }
  const span = samples.length ? (samples.at(-1).time - samples[0].time)/1000 : 0;
  if (samples.length < 7 || span < 30) return {state:"waiting", samples:samples.length, span};
  const values = samples.map(p => p.value);
  const delta = growthMedian3(values.slice(-3)) - growthMedian3(values.slice(0,3));
  let increasing = 0, nondecreasing = 0;
  for (let i=1;i<values.length;i++) {
    if (values[i] > values[i-1]) increasing++;
    if (values[i] >= values[i-1]) nondecreasing++;
  }
  const ratio = nondecreasing/(values.length-1);
  const candidate = delta >= GROWTH_RULES[kind] && increasing >= 3 && ratio >= 0.8;
  return {state:candidate ? "candidate" : "not_detected", samples:samples.length, span, delta, increasing, ratio};
}

function recordGrowth(d) {
  growthHistory.push(d ? {
    rss: {time:d.rss_monotonic_ms,value:d.rss_bytes},
    fd: d.fd_status === "ok" ? {time:d.fd_monotonic_ms,value:d.fd_count} : null
  } : {rss:null,fd:null});
  growthHistory = growthHistory.slice(-GROWTH_HISTORY_LIMIT);
  for (const kind of ["rss","fd"]) {
    const analysis = evaluateGrowth(growthHistory,kind);
    const candidate = analysis.state === "candidate";
    if (d && candidate && !growthTimelineActive[kind]) {
      growthTimelineEvents.push({kind,pid:d.pid,created:d.create_time,wall:d.sampled_at,
        delta:analysis.delta,span:analysis.span});
    }
    growthTimelineActive[kind] = candidate;
  }
  growthTimelineEvents = growthTimelineEvents.slice(-GROWTH_HISTORY_LIMIT);
}

function growthValue(kind, value) {
  if (value == null) return "—";
  return kind === "rss" ? (value/1024**2).toFixed(2) + " MiB" : value.toLocaleString() + " 個";
}

function growthButtons() {
  setAnalysisButton("growth-live", !selectionSnapshot());
  const b = element("growth-live");
  if (b) {
    b.textContent = "5秒観測 " + (growthLive ? "ON" : "OFF");
    b.setAttribute("aria-pressed", String(growthLive));
  }
  if (typeof refreshProcessWorkspace === "function") refreshProcessWorkspace();
}

function renderGrowth() {
  setText("growth-rss", growthValue("rss", growthCurrent?.rss_bytes));
  setText("growth-vms", growthValue("rss", growthCurrent?.vms_bytes));
  setText("growth-fd", growthValue("fd", growthCurrent?.fd_count));
  setText("growth-count", growthHistory.length + " / 120 点 · 左→右は取得順 · 各グラフ0から最大値");
  for (const kind of ["rss","fd"]) {
    const analysis = evaluateGrowth(growthHistory, kind);
    const unavailable = kind === "fd" && growthCurrent && growthCurrent.fd_status !== "ok";
    const labels = {restricted:"アクセス制限", unavailable:"ヘルパー未対応・混雑", timeout:"タイムアウト", failed:"取得失敗", truncated:"取得上限（総数不明）"};
    const label = unavailable ? labels[growthCurrent.fd_status] :
      {waiting:"観測不足",candidate:"継続的な増加候補",not_detected:"設定した増加条件に該当なし"}[analysis.state];
    setText("growth-"+kind+"-result", label);
    const result = element("growth-"+kind+"-result");
    if (result) result.className = analysis.state === "candidate" ? "growth-candidate" : "growth-neutral";
    const max = Math.max(1,...growthHistory.map(p => p[kind]?.value ?? 0));
    const description = analysis.samples + "点 / " + analysis.span.toFixed(1) + "秒" +
      (analysis.delta === undefined ? "" : " · 中央値差 " + (analysis.delta >= 0 ? "+" : "") +
        growthValue(kind, analysis.delta) + " · 非減少 " + Math.round(analysis.ratio*100) + "%") +
      " · 縦軸最大 " + growthValue(kind,max);
    setText("growth-"+kind+"-detail",description);
    const bars = element("growth-"+kind+"-bars");
    if (bars) {
      bars.replaceChildren();
      for (const p of growthHistory) {
        const bar = document.createElement("span");
        const point = p[kind];
        bar.style.height = point ? (point.value/max*100)+"%" : "3px";
        if (!point) bar.className = "missing";
        bar.title = point ? growthValue(kind,point.value) : "欠測";
        bars.appendChild(bar);
      }
    }
  }
  growthButtons();
}

function stopGrowth({clear=false,status="観測停止"}={}) {
  ++growthRequest;
  growthLive = false;
  growthBusy = false;
  growthCurrent = null;
  if (clear) {
    growthHistory = [];
    growthTimelineEvents = [];
    growthTimelineActive = {rss:false,fd:false};
    if (typeof window !== "undefined") window.dispatchEvent(new Event("imc-timeline-reset"));
  }
  else if (growthHistory.length && (growthHistory.at(-1).rss || growthHistory.at(-1).fd)) recordGrowth(null);
  setText("growth-status", selectedLabel(selectionSnapshot()) + " · " + status);
  renderGrowth();
}

async function loadGrowth() {
  const selection = selectionSnapshot();
  if (!selection || !growthLive || growthBusy || document.hidden) return;
  const request = ++growthRequest;
  growthBusy = true;
  try {
    const query = new URLSearchParams({create_time:String(selection.createTime)});
    const response = await fetchApi("/api/processes/"+selection.pid+"/growth?"+query);
    if (request !== growthRequest || !sameSelection(selection)) return;
    if (!response.ok) throw new Error(analysisError(response.status));
    if (!growthValid(response.data,selection)) throw new Error("観測データが不正です");
    growthCurrent = response.data;
    recordGrowth(growthCurrent);
    setText("growth-status",selectedLabel(selection)+" · "+new Date(growthCurrent.sampled_at*1000).toLocaleTimeString()+" · 観測中");
  } catch(error) {
    if (request !== growthRequest || !sameSelection(selection)) return;
    stopGrowth({status:error.message});
  } finally {
    if (request === growthRequest) {
      growthBusy = false;
      renderGrowth();
    }
  }
}

function initializeGrowth() {
  window.addEventListener("imc-selection-changed",() => stopGrowth({clear:true,status:"観測待ち"}));
  element("growth-clear")?.addEventListener("click",() => stopGrowth({clear:true,status:"履歴消去"}));
  element("growth-live")?.addEventListener("click",() => {
    if (growthLive) stopGrowth();
    else { growthLive=true; growthButtons(); loadGrowth(); }
  });
  document.addEventListener("visibilitychange",() => { if (document.hidden && growthLive) stopGrowth(); });
  setInterval(() => { if (growthLive && !document.hidden) loadGrowth(); },5000);
  stopGrowth({clear:true,status:"観測待ち"});
}
if (document.readyState === "loading") document.addEventListener("DOMContentLoaded",initializeGrowth,{once:true});
else initializeGrowth();
