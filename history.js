"use strict";

// The persistent panel is intentionally separate from live polling.
const RECORDED_USAGE = [
  { key: "cpu", color: "#50b5ff" },
  { key: "memory", color: "#a78bfa" },
  { key: "swap_percent", color: "#fbbf24" },
];
const RECORDED_IO = [
  { key: "disk_read_speed", color: "#50b5ff" },
  { key: "disk_write_speed", color: "#34d399" },
  { key: "network_download_speed", color: "#fbbf24" },
  { key: "network_upload_speed", color: "#fb7185" },
];
let recordedData = null;
let recordedIndex = 0;
let recordedPlayback = null;
let recordedRequestVersion = 0;
let recordedStatusVersion = 0;

function recordedTime(seconds) {
  return Number.isFinite(seconds) ? new Date(seconds * 1000).toLocaleString("ja-JP") : "—";
}

function recordedMetric(value, digits = 1, suffix = "") {
  return Number.isFinite(value) ? `${value.toFixed(digits)}${suffix}` : "N/A";
}

function recordedPair(first, second, digits = 1, suffix = "") {
  return `${recordedMetric(first, digits, suffix)} / ${recordedMetric(second, digits, suffix)}`;
}

// Break paths at null observations: never draw a line through missing data.
function recordedSegments(points, key) {
  const segments = [];
  let segment = [];
  for (const point of points) {
    if (Number.isFinite(point[key]) && point.sample_count > 0) {
      segment.push({ timestamp: point.timestamp, value: point[key] });
    } else if (segment.length) {
      segments.push(segment);
      segment = [];
    }
  }
  if (segment.length) segments.push(segment);
  return segments;
}

function drawRecordedChart(id, series, fixedMax = null, unit = "") {
  const canvas = element(id);
  if (!canvas) return;
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (width <= 0 || height <= 0) return;
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, width, height);
  ctx.font = "11px Arial, sans-serif";
  ctx.fillStyle = "#9da8b8";
  if (!recordedData || !recordedData.sample_count) {
    ctx.fillText("この期間に保存データがありません", 12, 25);
    return;
  }

  const { points, start, end } = recordedData;
  const left = 48, right = 10, top = 12, bottom = 30;
  const plotWidth = width - left - right, plotHeight = height - top - bottom;
  if (plotWidth <= 0 || plotHeight <= 0 || end <= start) return;
  const values = series.flatMap(({ key }) =>
    points.map(p => p[key]).filter(Number.isFinite)
  );
  const maximum = fixedMax ?? Math.max(0.1, ...values);
  const x = t => left + ((t - start) / (end - start)) * plotWidth;
  const y = v => top + (1 - v / maximum) * plotHeight;

  for (let tick = 0; tick <= 4; tick++) {
    const value = maximum * tick / 4;
    ctx.strokeStyle = "#374151";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(left, y(value));
    ctx.lineTo(width - right, y(value));
    ctx.stroke();
    ctx.fillStyle = "#9da8b8";
    ctx.textAlign = "right";
    ctx.fillText(`${value.toFixed(fixedMax ? 0 : 2)}${unit}`, left - 6, y(value) + 4);
  }

  // Clip plot content while keeping labels readable.
  ctx.save();
  ctx.beginPath();
  ctx.rect(left, top, plotWidth, plotHeight);
  ctx.clip();
  for (const { key, color } of series) {
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = 2;
    for (const segment of recordedSegments(points, key)) {
      ctx.beginPath();
      segment.forEach((point, i) => {
        if (i === 0) ctx.moveTo(x(point.timestamp), y(point.value));
        else ctx.lineTo(x(point.timestamp), y(point.value));
      });
      ctx.stroke();
      if (segment.length === 1) {
        ctx.beginPath();
        ctx.arc(x(segment[0].timestamp), y(segment[0].value), 2.5, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }
  const selected = points[recordedIndex];
  if (selected) {
    ctx.strokeStyle = "#f4f6fa";
    ctx.lineWidth = 1;
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(x(selected.timestamp), top);
    ctx.lineTo(x(selected.timestamp), top + plotHeight);
    ctx.stroke();
    ctx.setLineDash([]);
  }
  ctx.restore();

  ctx.fillStyle = "#9da8b8";
  const formatTick = t => new Date(t * 1000).toLocaleString("ja-JP",
    end - start >= 86400
      ? { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }
      : { hour: "2-digit", minute: "2-digit" });
  ctx.textAlign = "left";
  ctx.fillText(formatTick(start), left, height - 8);
  if (width >= 420) {
    ctx.textAlign = "center";
    ctx.fillText(formatTick((start + end) / 2), left + plotWidth / 2, height - 8);
  }
  ctx.textAlign = "right";
  ctx.fillText(formatTick(end), width - right, height - 8);
  ctx.textAlign = "left";
}

function drawRecordedCharts() {
  drawRecordedChart("recorded-usage-chart", RECORDED_USAGE, 100, "%");
  drawRecordedChart("recorded-io-chart", RECORDED_IO);
}

function renderRecordedPoint() {
  const point = recordedData?.points[recordedIndex];
  const count = point?.sample_count ?? 0;
  setText("recorded-point-time", point
    ? `${recordedTime(point.start)} 〜 ${recordedTime(point.end)}${count ? "" : " · 欠測"}`
    : "データなし");
  setText("recorded-cpu", recordedPair(point?.cpu, point?.cpu_peak, 1, "%"));
  setText("recorded-memory", recordedPair(point?.memory, point?.memory_peak, 1, "%"));
  setText("recorded-swap", recordedMetric(point?.swap_percent, 1, "%"));
  setText("recorded-pressure", count ? point.memory_pressure : "N/A");
  setText("recorded-disk", recordedPair(point?.disk_read_speed, point?.disk_write_speed, 2));
  setText("recorded-network", recordedPair(point?.network_download_speed, point?.network_upload_speed, 2));
  setText("recorded-swap-io", recordedPair(point?.swap_in_speed, point?.swap_out_speed, 2));
  setText("recorded-count", String(count));
  const slider = element("recorded-slider");
  if (slider) slider.value = String(recordedIndex);
  drawRecordedCharts();
}

function pauseRecordedPlayback() {
  if (recordedPlayback !== null) clearInterval(recordedPlayback);
  recordedPlayback = null;
  setText("recorded-play", "▶ 再生");
}

function lastRecordedIndex(points) {
  for (let i = points.length - 1; i >= 0; i--) {
    if (points[i].sample_count > 0) return i;
  }
  return 0;
}

function installRecordedData(data) {
  pauseRecordedPlayback();
  recordedData = data;
  recordedIndex = lastRecordedIndex(data?.points ?? []);
  const usable = Boolean(data?.sample_count);
  const slider = element("recorded-slider");
  if (slider) {
    slider.max = String(Math.max(0, (data?.points.length ?? 1) - 1));
    slider.disabled = !usable;
  }
  const play = element("recorded-play");
  if (play) play.disabled = !usable;
  renderRecordedPoint();
}

function toggleRecordedPlayback() {
  if (recordedPlayback !== null) { pauseRecordedPlayback(); return; }
  if (!recordedData?.sample_count) return;
  const points = recordedData.points;
  // Start with the first observation, not with hours of leading empty buckets.
  if (recordedIndex >= lastRecordedIndex(points)) {
    recordedIndex = points.findIndex(point => point.sample_count > 0);
  }
  renderRecordedPoint();
  setText("recorded-play", "⏸ 一時停止");
  recordedPlayback = setInterval(() => {
    if (recordedIndex >= points.length - 1) { pauseRecordedPlayback(); return; }
    recordedIndex++;
    renderRecordedPoint();
  }, 400);
}

async function refreshRecordedStatus() {
  const version = ++recordedStatusVersion;
  try {
    const response = await fetchApi("/api/history/status");
    if (version !== recordedStatusVersion) return null;
    if (!response.ok) throw new Error("History status unavailable");
    const s = response.data;
    const labels = { recording: "保存中", starting: "準備中", disabled: "保存OFF",
      error: "保存エラー", stopped: "停止" };
    const badge = element("recorded-state");
    if (badge) badge.dataset.state = s.state;
    setText("recorded-state", labels[s.state] ?? "不明");
    const configuration = `約${s.interval_seconds}秒間隔 · 最大${s.retention_days}日 / ${s.max_rows.toLocaleString()}件`;
    const totals = s.record_count === null ? "" : ` · 保存済 ${s.record_count.toLocaleString()}件`;
    const dropped = s.dropped_samples ? ` · 保存失敗/超過 ${s.dropped_samples}件` : "";
    const bounds = s.oldest_at === null ? "" : ` · ${recordedTime(s.oldest_at)} 〜 ${recordedTime(s.newest_at)}`;
    setText("recorded-storage-status", `${s.error ? s.error + " · " : ""}${configuration}${totals}${dropped}${bounds}`);
    return s;
  } catch (_) {
    if (version !== recordedStatusVersion) return null;
    const badge = element("recorded-state");
    if (badge) badge.dataset.state = "error";
    setText("recorded-state", "取得エラー");
    setText("recorded-storage-status", "保存状況を取得できません");
    return null;
  }
}

async function loadRecordedHistory() {
  const version = ++recordedRequestVersion;
  pauseRecordedPlayback();
  setText("recorded-result", "保存履歴を取得中…");
  const seconds = Number(element("recorded-range")?.value ?? 3600);
  const endValue = element("recorded-end")?.value ?? "";
  const end = endValue ? new Date(endValue).getTime() / 1000 : null;
  if (endValue && !Number.isFinite(end)) {
    setText("recorded-result", "終了時刻を確認してください");
    return;
  }
  try {
    const status = await refreshRecordedStatus();
    if (version !== recordedRequestVersion) return;
    if (status?.enabled === false) {
      installRecordedData(null);
      setText("recorded-result", status.error ?? "永続保存は無効です");
      return;
    }
    const query = new URLSearchParams({ seconds: String(seconds), max_points: "360" });
    if (end !== null) query.set("end", String(end));
    const response = await fetchApi("/api/history/system?" + query.toString());
    if (version !== recordedRequestVersion) return;
    if (!response.ok) throw new Error("History not available");
    const data = response.data;
    installRecordedData(data);
    setText("recorded-result", data.sample_count
      ? `${data.sample_count.toLocaleString()}サンプル · ${data.bucket_seconds}秒区間平均（CPU/RAM最大値も保持）`
      : "この期間の保存データはありません。監視を続けてから更新してください。");
  } catch (_) {
    if (version !== recordedRequestVersion) return;
    installRecordedData(null);
    setText("recorded-result", "保存履歴を取得できません。準備中の場合は少し待って更新してください。");
  }
}

function initializeRecordedHistory() {
  element("recorded-refresh")?.addEventListener("click", loadRecordedHistory);
  element("recorded-range")?.addEventListener("change", loadRecordedHistory);
  element("recorded-end")?.addEventListener("change", loadRecordedHistory);
  element("recorded-latest")?.addEventListener("click", () => {
    const end = element("recorded-end");
    if (end) end.value = "";
    loadRecordedHistory();
  });
  element("recorded-slider")?.addEventListener("input", event => {
    pauseRecordedPlayback();
    recordedIndex = Number(event.target.value);
    renderRecordedPoint();
  });
  element("recorded-play")?.addEventListener("click", toggleRecordedPlayback);
  window.addEventListener("resize", drawRecordedCharts);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) pauseRecordedPlayback();
  });
  setInterval(() => { if (!document.hidden) refreshRecordedStatus(); }, 15000);
  loadRecordedHistory();
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", initializeRecordedHistory, { once: true });
} else {
  initializeRecordedHistory();
}
