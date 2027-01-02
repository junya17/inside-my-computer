"use strict";

const SYSCALL_HISTORY_LIMIT = 120;
let syscallHistory = [];
let syscallPrevious = null;
let syscallData = null;
let syscallBusy = false;
let syscallRequest = 0;
let syscallLive = false;

function syscallValid(d, selection) {
  return d && d.pid === selection.pid && d.create_time === selection.createTime &&
    Number.isFinite(d.sampled_at) && Number.isFinite(d.sample_monotonic_ms) &&
    d.counter_bits === 32 && ["mach_calls", "unix_calls"].every(key =>
      Number.isInteger(d[key]) && d[key] >= 0 && d[key] <= 0xffffffff);
}

function syscallDelta(previous, current) {
  if (!previous || previous.pid !== current.pid || previous.create_time !== current.create_time) return null;
  const elapsed = (current.sample_monotonic_ms - previous.sample_monotonic_ms) / 1000;
  const mach = current.mach_calls - previous.mach_calls;
  const unix = current.unix_calls - previous.unix_calls;
  if (!Number.isFinite(elapsed) || elapsed <= 0 || mach < 0 || unix < 0) return null;
  return {elapsed, mach, unix, machRate: mach / elapsed, unixRate: unix / elapsed};
}

function recordSyscalls(d) {
  const delta = d ? syscallDelta(syscallPrevious, d) : null;
  syscallPrevious = d;
  syscallHistory.push({time: d?.sampled_at ?? Date.now() / 1000, delta});
  syscallHistory = syscallHistory.slice(-SYSCALL_HISTORY_LIMIT);
}

function syscallButtons() {
  const selected = selectionSnapshot();
  setAnalysisButton("syscall-load", !selected || syscallBusy);
  setAnalysisButton("syscall-live", !selected);
  if (typeof refreshProcessWorkspace === "function") refreshProcessWorkspace();
}

function setSyscallLive(value) {
  syscallLive = value;
  const button = element("syscall-live");
  if (button) {
    button.textContent = "5秒観測 " + (value ? "ON" : "OFF");
    button.setAttribute("aria-pressed", String(value));
  }
}

function renderSyscalls() {
  const delta = syscallHistory.at(-1)?.delta;
  const count = v => v == null ? "—" : v.toLocaleString();
  const rate = v => v == null ? "—" : v.toLocaleString(undefined, {maximumFractionDigits: 1});
  setText("syscall-mach", count(syscallData?.mach_calls));
  setText("syscall-unix", count(syscallData?.unix_calls));
  setText("syscall-mach-rate", rate(delta?.machRate));
  setText("syscall-unix-rate", rate(delta?.unixRate));
  setText("syscall-note", (delta ? "直近 " + delta.elapsed.toFixed(2) + " 秒間の平均" :
    "差分なし（初回・欠測・カウンター減少など）") + " · " + syscallHistory.length + "/120 点");
  const maximum = Math.max(1, ...syscallHistory.flatMap(p => p.delta ? [p.delta.machRate,p.delta.unixRate] : []));
  setText("syscall-scale", "縦軸最大 " + rate(maximum) + " 回/秒 · 左→右は取得順");
  const bars = element("syscall-bars");
  if (bars) {
    bars.replaceChildren();
    for (const p of syscallHistory) {
      const group = document.createElement("div");
      group.className = "syscall-bar-group";
      group.title = new Date(p.time*1000).toLocaleTimeString() + (p.delta ?
        " Mach " + rate(p.delta.machRate) + " / Unix " + rate(p.delta.unixRate) + " 回/秒" : " · 欠測/基準値");
      if (p.delta) {
        for (const key of ["machRate", "unixRate"]) {
          const bar = document.createElement("span");
          bar.className = key;
          bar.style.height = (p.delta[key] / maximum * 100) + "%";
          group.appendChild(bar);
        }
      } else group.classList.add("missing");
      bars.appendChild(group);
    }
  }
  const tbody = element("syscall-table");
  if (tbody) {
    tbody.replaceChildren();
    for (const p of syscallHistory.slice().reverse()) {
      tbody.appendChild(rowFor([new Date(p.time*1000).toLocaleTimeString(),
        p.delta?.elapsed.toFixed(2), p.delta?.mach, p.delta?.unix]));
    }
  }
  syscallButtons();
}

function clearSyscalls() {
  ++syscallRequest;
  syscallBusy = false;
  syscallPrevious = null;
  syscallHistory = [];
  syscallData = null;
  setSyscallLive(false);
  setText("syscall-status", selectedLabel(selectionSnapshot()));
  renderSyscalls();
}

async function loadSyscalls() {
  const selection = selectionSnapshot();
  if (!selection || syscallBusy || document.hidden) return;
  const request = ++syscallRequest;
  syscallBusy = true;
  syscallButtons();
  setText("syscall-status", selectedLabel(selection) + " · 取得中…");
  try {
    const query = new URLSearchParams({create_time: String(selection.createTime)});
    const response = await fetchApi("/api/processes/" + selection.pid + "/syscalls?" + query);
    if (request !== syscallRequest || !sameSelection(selection)) return;
    if (!response.ok) throw new Error(analysisError(response.status));
    const data = response.data;
    if (!syscallValid(data, selection)) throw new Error("観測データが不正です");
    syscallData = data;
    recordSyscalls(data);
    setText("syscall-status", selectedLabel(selection) + " · " +
      new Date(data.sampled_at*1000).toLocaleTimeString() + " · OS報告の集計値");
  } catch (error) {
    if (request !== syscallRequest || !sameSelection(selection)) return;
    syscallData = null;
    recordSyscalls(null);
    setSyscallLive(false);
    setText("syscall-status", selectedLabel(selection) + " · " + error.message);
  } finally {
    if (request === syscallRequest) {
      syscallBusy = false;
      renderSyscalls();
    }
  }
}

function initializeSyscalls() {
  window.addEventListener("imc-selection-changed", clearSyscalls);
  element("syscall-load")?.addEventListener("click", loadSyscalls);
  element("syscall-clear")?.addEventListener("click", clearSyscalls);
  element("syscall-live")?.addEventListener("click", () => {
    setSyscallLive(!syscallLive);
    if (syscallLive) loadSyscalls();
  });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden && (syscallLive || syscallBusy || syscallPrevious)) {
      // Stop polling and invalidate in-flight work; never bridge an unobserved gap.
      ++syscallRequest;
      syscallBusy = false;
      setSyscallLive(false);
      syscallData = null;
      recordSyscalls(null);
      setText("syscall-status", selectedLabel(selectionSnapshot()) + " · 観測停止");
      renderSyscalls();
    }
  });
  setInterval(() => { if (syscallLive && !document.hidden) loadSyscalls(); }, 5000);
  clearSyscalls();
}
if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", initializeSyscalls, {once:true});
} else initializeSyscalls();
