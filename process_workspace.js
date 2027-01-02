"use strict";

// Presentation only: no new fetches, timers, storage, process actions or helper calls.
let workspaceDetail = null;
let workspaceDetailFailed = false;
const WORKSPACE_TARGETS = Object.freeze({
  cpu:"process-cpu-inspector", memory:"memory-map-inspector", threads:"thread-inspector",
  fd:"fd-inspector", network:"network-inspector", syscall:"syscall-inspector",
  growth:"growth-inspector", relationship:"process-tree",
});

function workspaceMatches(data, selection) {
  return Boolean(data && selection && data.pid === selection.pid &&
    data.create_time === selection.createTime);
}

function workspaceNumber(value, decimals = 0, suffix = "") {
  return Number.isFinite(value) && value >= 0 ? value.toFixed(decimals) + suffix : "—";
}

function workspaceObservedAt(data) {
  if (!Number.isFinite(data?.sampled_at)) return "観測時刻不明";
  const date = new Date(data.sampled_at * 1000);
  return Number.isFinite(date.getTime()) ? date.toLocaleTimeString() + " 観測" : "観測時刻不明";
}

function workspaceCard(key, value, meta, state = "") {
  setText("workspace-" + key + "-value", value);
  setText("workspace-" + key + "-meta", meta);
  const button = element("workspace-" + key);
  if (button) button.dataset.state = state;
}

function workspaceManual(key, data, selection, busy, display, suffix = "") {
  const valid = workspaceMatches(data, selection);
  if (busy) return workspaceCard(key, "—", "取得中");
  if (!valid) return workspaceCard(key, "—", "未取得・取得不可（詳細参照）");
  workspaceCard(key, display(data), workspaceObservedAt(data) + suffix);
}

// Called only after the existing inspector has validated and displayed a sample.
// CPU belongs to this exact monotonic observation or is unavailable (warm-up/reset).
function captureWorkspaceDetail(process) {
  const selection = selectionSnapshot();
  if (!workspaceMatches(process, selection)) return;
  workspaceDetail = {
    pid: process.pid, create_time: process.create_time, version: selection.version,
    cpu: processCpuTimes.at(-1) === process.sample_monotonic_ms ? processCpuHistory.at(-1) : null,
    rss: process.rss_mib, threads: process.threads, status: process.status,
    receivedAt: Date.now(),
  };
  workspaceDetailFailed = false;
  refreshProcessWorkspace();
}

function clearWorkspaceDetail(failed = false) {
  workspaceDetail = null;
  workspaceDetailFailed = failed;
  refreshProcessWorkspace();
}

function refreshProcessWorkspace() {
  if (!element("process-workspace")) return;
  const selection = selectionSnapshot();
  for (const key of Object.keys(WORKSPACE_TARGETS)) {
    const button = element("workspace-" + key);
    if (button) button.disabled = !selection;
  }
  setText("workspace-name", selection ? selection.name : "未選択");
  setText("workspace-identity", selection ? "PID " + selection.pid : "PIDを選択してください");
  if (!selection) {
    setText("workspace-status", "観測待ち");
    for (const key of Object.keys(WORKSPACE_TARGETS)) workspaceCard(key, "—", "選択待ち");
    return;
  }

  const detail = workspaceMatches(workspaceDetail, selection) && workspaceDetail.version === selection.version
    ? workspaceDetail : null;
  const detailMeta = detail ? new Date(detail.receivedAt).toLocaleTimeString() + " 受信"
    : workspaceDetailFailed ? "取得不可（詳細参照）" : "観測待ち";
  setText("workspace-status", detail ? "OS状態: " + detail.status : detailMeta);
  workspaceCard("cpu", workspaceNumber(detail?.cpu, 1, "%"), detail?.cpu == null && detail
    ? "差分なし・基準値" : detailMeta);
  workspaceCard("threads", workspaceNumber(detail?.threads, 0, " threads"), detailMeta + " · OS報告数");
  const regionValid = workspaceMatches(regionData, selection);
  const regionMeta = regionBusy ? "領域取得中" : regionValid
    ? workspaceObservedAt(regionData) + " · 取得ページ " + workspaceNumber(regionData.region_count) + " 領域"
    : "領域は手動取得・取得不可";
  workspaceCard("memory", workspaceNumber(detail?.rss, 1, " MiB RSS"), detailMeta + " · " + regionMeta);
  workspaceManual("fd", fdData, selection, fdBusy, d =>
    (d.possibly_truncated ? "≥ " : "") + workspaceNumber(d.observed_count, 0, " FD"));
  workspaceManual("network", networkData, selection, networkBusy, d =>
    workspaceNumber(d.socket_count, 0, " sockets"),
    networkData?.possibly_truncated ? " · 部分取得" : " · OS報告分");
  workspaceManual("syscall", syscallData, selection, syscallBusy, () => {
    const delta = syscallHistory.at(-1)?.delta;
    return delta ? "M " + workspaceNumber(delta.machRate, 1) + " / U " + workspaceNumber(delta.unixRate, 1)
      : "基準値・差分なし";
  }, " · 回/秒（区間平均）");

  if (workspaceMatches(growthCurrent, selection)) {
    const rss = evaluateGrowth(growthHistory, "rss").state;
    const fd = growthCurrent.fd_status === "ok" ? evaluateGrowth(growthHistory, "fd").state : "waiting";
    const candidates = [rss === "candidate" ? "RSS" : null, fd === "candidate" ? "FD" : null].filter(Boolean);
    const value = candidates.length ? candidates.join(" / ") + " 候補"
      : rss === "not_detected" && fd === "not_detected" ? "条件該当なし" : "観測不足・一部取得不可";
    workspaceCard("growth", value, workspaceObservedAt(growthCurrent) + " · ヒューリスティック",
      candidates.length ? "candidate" : "");
  } else workspaceCard("growth", "—", growthLive ? "観測待ち" : "観測OFF・取得不可");
  workspaceCard("relationship", "Process tree", "観測された親子関係（全体）");
}

function initializeProcessWorkspace() {
  window.addEventListener("imc-selection-changed", () => clearWorkspaceDetail());
  for (const [key, targetId] of Object.entries(WORKSPACE_TARGETS)) {
    element("workspace-" + key)?.addEventListener("click", () => {
      if (!selectionSnapshot()) return;
      if (key === "relationship") {
        const graphSelection = element("graph-selection");
        if (graphSelection && !graphSelection.disabled) graphSelection.click();
      }
      const target = element(targetId);
      target?.focus({preventScroll:true});
      target?.scrollIntoView({block:"start"});
    });
  }
  refreshProcessWorkspace();
}

if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", initializeProcessWorkspace, {once:true});
else initializeProcessWorkspace();
