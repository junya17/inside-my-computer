"use strict";

const REGION_PAGE_SIZE = 128;
const PERMISSION_COLORS = {
  "---": "#64748b", "r--": "#38bdf8", "rw-": "#34d399", "r-x": "#a78bfa",
  "rwx": "#fbbf24", "-wx": "#f97316", "--x": "#c084fc", "-w-": "#14b8a6",
};
let regionData = null;
let regionBack = [];
let regionRequest = 0;
let regionBusy = false;
let networkData = null;
let networkRequest = 0;
let networkBusy = false;
let pidRequest = 0;
let fdData = null;
let fdBusy = false;
let fdRequest = 0;
let fdLive = false;
let fdHistory = [];
let fdPage = 0;
const FD_PAGE_SIZE = 128;
const FD_HISTORY_LIMIT = 120;
const FD_COLORS = {VNODE:"#60a5fa", SOCKET:"#34d399", PIPE:"#fbbf24", KQUEUE:"#a78bfa",
  PSHM:"#22d3ee", PSEM:"#fb923c", FSEVENTS:"#f472b6", ATALK:"#94a3b8", NETPOLICY:"#c084fc", CHANNEL:"#2dd4bf", NEXUS:"#818cf8", UNKNOWN:"#64748b"};

function bytesLabel(value) {
  try {
    const bytes = BigInt(value);
    if (bytes < 0n) return "—";
    const units = ["B", "KiB", "MiB", "GiB", "TiB", "PiB", "EiB"];
    let index = 0, divisor = 1n;
    while (index < units.length - 1 && bytes >= divisor * 1024n) {
      divisor *= 1024n;
      index++;
    }
    if (!index) return String(bytes) + " B";
    const hundredths = bytes * 100n / divisor;
    return String(hundredths / 100n) + "." + String(hundredths % 100n).padStart(2, "0") + " " + units[index];
  } catch (_) { return "—"; }
}

function addressLabel(endpoint) {
  if (!endpoint) return "—";
  const addr = endpoint.address.includes(":") ? "[" + endpoint.address + "]" : endpoint.address;
  return addr + ":" + endpoint.port;
}

function selectionSnapshot() {
  return selectedProcessPid === null ? null : {
    pid: selectedProcessPid, createTime: selectedProcessCreateTime,
    name: selectedProcessName, version: processSelectionVersion,
  };
}

function sameSelection(snapshot) {
  return snapshot !== null && selectedProcessPid === snapshot.pid &&
    selectedProcessCreateTime === snapshot.createTime && processSelectionVersion === snapshot.version;
}

function selectedLabel(selection) {
  return selection ? selection.name + " · PID " + selection.pid : "プロセスを選択してください";
}

function analysisError(status) {
  return {
    403: "macOSのアクセス制限により取得できません（権限の昇格は不要）",
    404: "プロセスが終了しました",
    409: "プロセスが変わりました。再選択してください",
    502: "解析情報を取得できません（OS非対応・ヘルパー応答など）",
    503: "ヘルパーが未ビルド、または解析処理が混雑しています",
    504: "解析がタイムアウトしました",
  }[status] ?? "取得できません。再試行してください";
}

function setAnalysisButton(id, disabled) {
  const button = element(id);
  if (button) button.disabled = disabled;
}

function rowFor(values, addressColumns = []) {
  const row = document.createElement("tr");
  values.forEach((value, index) => {
    const cell = document.createElement("td");
    cell.textContent = String(value ?? "—");
    if (addressColumns.includes(index)) cell.classList.add("address-cell");
    row.appendChild(cell);
  });
  return row;
}

function regionMatches(region, filter) {
  if (filter === "read") return region.rwx.includes("r");
  if (filter === "write") return region.rwx.includes("w");
  if (filter === "exec") return region.rwx.includes("x");
  if (filter === "wx") return region.rwx.includes("w") && region.rwx.includes("x");
  return true;
}

function socketMatches(item, filter) {
  return filter === "all" || item.protocol === filter || item.state === filter;
}

function renderRegionRows() {
  const tbody = element("regions-table");
  if (!tbody) return;
  tbody.replaceChildren();
  if (!regionData) return;
  const filter = element("regions-filter")?.value || "all";
  const rows = regionData.regions.filter(item => regionMatches(item, filter));
  for (const item of rows) {
    const row = rowFor([
      item.start, item.end_exclusive, bytesLabel(item.size_bytes), item.rwx, item.max_rwx,
      item.resident_pages, item.swapped_out_pages, item.dirty_pages,
      item.private_resident_pages + " / " + item.shared_resident_pages, item.user_tag, item.share_mode_name + " (" + item.share_mode + ")",
    ], [0, 1]);
    row.children[2].title = item.size_bytes + " bytes";
    row.children[3].classList.add("protection-text");
    row.children[4].classList.add("protection-text");
    row.dataset.wx = String(regionMatches(item, "wx"));
    tbody.appendChild(row);
  }
  setText("regions-page-label", "表示 " + rows.length + " / " + regionData.region_count +
    " 領域 · 開始カーソル " + regionData.cursor + " · ページ " + (regionBack.length + 1));
}

function renderRegionSummary() {
  const addressBar = element("regions-address-bar");
  const bar = element("regions-permission-bar");
  const legend = element("regions-permission-legend");
  addressBar?.replaceChildren();
  bar?.replaceChildren();
  legend?.replaceChildren();
  setText("regions-count", regionData ? String(regionData.region_count) : "—");
  setText("regions-mapped", regionData ? bytesLabel(regionData.mapped_bytes) : "—");
  setText("regions-resident", regionData ? regionData.resident_pages_sum.toLocaleString() : "—");
  setText("regions-swapped", regionData ? regionData.swapped_out_pages_sum.toLocaleString() : "—");
  setText("regions-page-size", regionData?.host_page_size ? bytesLabel(regionData.host_page_size) : "—");
  if (regionData) {
    const total = Number(regionData.mapped_bytes);
    if (addressBar && total > 0) {
      for (const item of regionData.regions) {
        const segment = document.createElement("span");
        segment.style.backgroundColor = PERMISSION_COLORS[item.rwx] || "#64748b";
        segment.style.width = (Number(item.size_bytes) / total * 100) + "%";
        segment.title = item.start + " – " + item.end_exclusive + " · " + item.rwx + " · " + bytesLabel(item.size_bytes);
        addressBar.appendChild(segment);
      }
    }
    for (const item of regionData.permissions) {
      const color = PERMISSION_COLORS[item.rwx] || "#64748b";
      if (bar && total > 0) {
        const segment = document.createElement("span");
        segment.style.backgroundColor = color;
        segment.style.width = (Number(item.mapped_bytes) / total * 100) + "%";
        segment.title = item.rwx + " " + bytesLabel(item.mapped_bytes);
        bar.appendChild(segment);
      }
      if (legend) {
        const label = document.createElement("span");
        const swatch = document.createElement("i");
        swatch.style.backgroundColor = color;
        label.append(swatch, document.createTextNode(item.rwx + " " + bytesLabel(item.mapped_bytes) +
          " (" + item.region_count + ")"));
        legend.appendChild(label);
      }
    }
  } else {
    setText("regions-page-label", "仮想アドレス・権限・タグ・ページ数。マップは非原子的な観測です。");
  }
  renderRegionRows();
  updateAnalysisButtons();
}

function renderNetworkRows() {
  const tbody = element("network-table");
  if (!tbody) return;
  tbody.replaceChildren();
  if (!networkData) { setText("network-fd-note", ""); return; }
  const filter = element("network-filter")?.value || "all";
  const rawFd = element("network-fd-filter")?.value ?? "";
  const fd = rawFd === "" ? null : Number(rawFd);
  const matches = networkData.sockets.filter(s => socketMatches(s, filter) &&
    (fd === null || s.fd === fd));
  setText("network-fd-note", fd === null ? "" : "FD " + fd + " · 表示 " + matches.length +
    " 件。別時刻の観測なのでFD再利用の可能性あり。未一致は非INET・未取得・終了などの可能性。");
  for (const item of matches) {
    tbody.appendChild(rowFor([item.family, item.protocol, addressLabel(item.local),
      addressLabel(item.remote), item.state, item.fd], [2, 3]));
  }
}

function renderNetworkSummary() {
  setText("network-count", networkData ? networkData.socket_count + " / " + networkData.enumerated_count : "—");
  setText("network-protocols", networkData ? networkData.tcp_count + " / " + networkData.udp_count : "—");
  setText("network-listening", networkData ? String(networkData.listening_count) : "—");
  setText("network-established", networkData ? String(networkData.established_count) : "—");
  renderNetworkRows();
  updateAnalysisButtons();
}

function updateAnalysisButtons() {
  const selected = selectedProcessPid !== null;
  setAnalysisButton("regions-load", !selected || regionBusy);
  setAnalysisButton("regions-prev", !selected || regionBusy || !regionBack.length);
  setAnalysisButton("regions-next", !selected || regionBusy || !regionData?.next_cursor);
  setAnalysisButton("network-load", !selected || networkBusy);
  setAnalysisButton("fd-load", !selected || fdBusy);
  setAnalysisButton("fd-live", !selected);
  if (typeof refreshProcessWorkspace === "function") refreshProcessWorkspace();
}

function resetAnalysisSelection() {
  regionRequest++;
  networkRequest++;
  pidRequest++;
  regionBusy = false;
  networkBusy = false;
  regionData = null;
  regionBack = [];
  networkData = null;
  fdRequest++;
  fdBusy = false;
  fdData = null;
  fdHistory = [];
  fdPage = 0;
  setFdLive(false);
  const fdFilter = element("network-fd-filter");
  if (fdFilter) fdFilter.value = "";
  setText("fd-status", selectedLabel(selectionSnapshot()));
  renderFdSummary();
  renderFdHistory();
  setText("analysis-pid-status", "");
  const label = selectedLabel(selectionSnapshot());
  setText("regions-status", label);
  setText("network-status", label);
  renderRegionSummary();
  renderNetworkSummary();
}

async function loadRegions(cursor = "0x0", back = []) {
  const selection = selectionSnapshot();
  if (!selection || regionBusy) return;
  const request = ++regionRequest;
  regionBusy = true;
  updateAnalysisButtons();
  setText("regions-status", selectedLabel(selection) + " · 取得中…");
  try {
    const query = new URLSearchParams({ create_time: String(selection.createTime),
      cursor, limit: String(REGION_PAGE_SIZE) });
    const response = await fetchApi("/api/processes/" + selection.pid + "/regions?" + query.toString());
    if (request !== regionRequest || !sameSelection(selection)) return;
    if (!response.ok) throw new Error(analysisError(response.status));
    const data = response.data;
    if (data.pid !== selection.pid || data.create_time !== selection.createTime) throw new Error(analysisError(409));
    regionData = data;
    regionBack = back;
    const reason = {
      limit: "次ページへ続く可能性あり", end_of_map: "列挙終了",
      map_changed: "マップ変化により部分取得", access_restricted: "アクセス制限により部分取得",
      query_failed: "OS応答により部分取得",
    }[data.stop_reason];
    setText("regions-status", selectedLabel(selection) + " · " + reason + " · " + new Date(data.sampled_at * 1000).toLocaleTimeString());
    renderRegionSummary();
  } catch (error) {
    if (request !== regionRequest || !sameSelection(selection)) return;
    regionData = null;
    regionBack = [];
    setText("regions-status", selectedLabel(selection) + " · " + error.message);
    renderRegionSummary();
  } finally {
    if (request === regionRequest) {
      regionBusy = false;
      updateAnalysisButtons();
    }
  }
}

async function loadNetwork() {
  const selection = selectionSnapshot();
  if (!selection || networkBusy) return;
  const request = ++networkRequest;
  networkBusy = true;
  updateAnalysisButtons();
  setText("network-status", selectedLabel(selection) + " · 取得中…");
  try {
    const query = new URLSearchParams({ create_time: String(selection.createTime) });
    const response = await fetchApi("/api/processes/" + selection.pid + "/network?" + query.toString());
    if (request !== networkRequest || !sameSelection(selection)) return;
    if (!response.ok) throw new Error(analysisError(response.status));
    const data = response.data;
    if (data.pid !== selection.pid || data.create_time !== selection.createTime) throw new Error(analysisError(409));
    networkData = data;
    setText("network-status", selectedLabel(selection) + " · " + new Date(data.sampled_at * 1000).toLocaleTimeString() +
      (data.possibly_truncated ? " · 一部のみ取得" : " · OS報告分"));
    renderNetworkSummary();
  } catch (error) {
    if (request !== networkRequest || !sameSelection(selection)) return;
    networkData = null;
    setText("network-status", selectedLabel(selection) + " · " + error.message);
    renderNetworkSummary();
  } finally {
    if (request === networkRequest) {
      networkBusy = false;
      updateAnalysisButtons();
    }
  }
}

// Record aggregate counts only; never retain FD numbers, IPs or process names in history.
function fdHistoryPoint(data, time = Date.now()/1000) {
  const complete = data && !data.possibly_truncated && Number.isInteger(data.fd_count);
  return {sampled_at: data?.sampled_at ?? time, count: complete ? data.fd_count : null,
    vnode: complete ? data.type_counts.VNODE ?? 0 : null,
    socket: complete ? data.type_counts.SOCKET ?? 0 : null,
    pipe: complete ? data.type_counts.PIPE ?? 0 : null};
}

function recordFdHistory(data) {
  fdHistory.push(fdHistoryPoint(data));
  if (fdHistory.length > FD_HISTORY_LIMIT) fdHistory.shift();
  renderFdHistory();
}

function renderFdHistory() {
  const valid = fdHistory.filter(p => p.count !== null);
  const max = Math.max(1, ...valid.map(p => p.count));
  setText("fd-history-summary", fdHistory.length + " / " + FD_HISTORY_LIMIT +
    " 点 · 最大 " + (valid.length ? Math.max(...valid.map(p => p.count)) : "—") + " · 欠測 " +
    (fdHistory.length - valid.length));
  const bars = element("fd-history-bars");
  bars?.replaceChildren();
  if (bars) for (const point of fdHistory) {
    const bar = document.createElement("span");
    bar.style.height = point.count === null ? "4px" : Math.max(2, point.count/max*100) + "%";
    if (point.count === null) bar.className = "missing";
    bar.title = new Date(point.sampled_at*1000).toLocaleTimeString() + " · " + (point.count ?? "欠測");
    bars.appendChild(bar);
  }
  bars?.setAttribute("aria-label", "FD使用数 " + fdHistory.map(p=>p.count ?? "欠測").join(", "));
  const body = element("fd-history-table");
  body?.replaceChildren();
  if (body) for (const p of fdHistory.slice(-10).reverse()) {
    body.appendChild(rowFor([new Date(p.sampled_at*1000).toLocaleTimeString(), p.count, p.vnode, p.socket, p.pipe]));
  }
}

function renderFdRows() {
  const body = element("fd-table");
  if (!body) return;
  body.replaceChildren();
  const filter = element("fd-filter")?.value ?? "all";
  const rows = (fdData?.descriptors ?? []).filter(p=>filter==="all" || filter===p.kind);
  fdPage = Math.min(Math.max(0, fdPage), Math.max(0, Math.ceil(rows.length / FD_PAGE_SIZE)-1));
  const start = fdPage * FD_PAGE_SIZE;
  setText("fd-page", rows.length ? (start+1) + "–" + Math.min(start+FD_PAGE_SIZE, rows.length) + " / " + rows.length : "0 件");
  setAnalysisButton("fd-prev", fdPage===0);
  setAnalysisButton("fd-next", start+FD_PAGE_SIZE>=rows.length);
  for (const p of rows.slice(start,start+FD_PAGE_SIZE)) {
    const row = rowFor([p.fd, p.kind + " (" + p.type_code + ")", p.standard_slot, "—"]);
    if (p.kind === "SOCKET") {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "recorded-button";
      button.textContent = "通信照合";
      button.addEventListener("click", () => inspectSocketFd(p.fd));
      row.children[3].replaceChildren(button);
    }
    body.appendChild(row);
  }
}

function renderFdSummary() {
  const counts = fdData?.type_counts ?? {};
  setText("fd-count", fdData ? (fdData.possibly_truncated ? "≥ " : "") + fdData.observed_count : "—");
  for (const [id,kind] of [["fd-vnode","VNODE"],["fd-sockets","SOCKET"],["fd-pipes","PIPE"]]) {
    setText(id, fdData ? (fdData.possibly_truncated ? "≥ " : "") + (counts[kind] ?? 0) : "—");
  }
  setText("fd-types", fdData ? Object.entries(counts).map(([k,v])=>k+" "+v).join(" · ") || "0 件" : "—");
  const bar = element("fd-type-bar");
  bar?.replaceChildren();
  if (bar && fdData?.observed_count) for (const [kind,count] of Object.entries(counts)) {
    const segment = document.createElement("span");
    segment.style.width = (count/fdData.observed_count*100) + "%";
    segment.style.backgroundColor = FD_COLORS[kind] || FD_COLORS.UNKNOWN;
    segment.title = kind + " " + count;
    bar.appendChild(segment);
  }
  renderFdRows();
  updateAnalysisButtons();
}

function setFdLive(value) {
  fdLive = value;
  const button = element("fd-live");
  if (button) {
    button.textContent = "5秒記録 " + (value ? "ON" : "OFF");
    button.setAttribute("aria-pressed", String(value));
  }
}

async function loadFds() {
  const selection = selectionSnapshot();
  if (!selection || fdBusy) return;
  const request = ++fdRequest;
  fdBusy = true;
  updateAnalysisButtons();
  setText("fd-status", selectedLabel(selection) + " · 取得中…");
  try {
    const query = new URLSearchParams({create_time: String(selection.createTime)});
    const response = await fetchApi("/api/processes/" + selection.pid + "/fds?" + query);
    if (request !== fdRequest || !sameSelection(selection)) return;
    if (!response.ok) throw new Error(analysisError(response.status));
    const d = response.data;
    if (d.pid !== selection.pid || d.create_time !== selection.createTime) throw new Error(analysisError(409));
    fdData = d;
    setText("fd-status", selectedLabel(selection) + " · " + new Date(d.sampled_at*1000).toLocaleTimeString() +
      (d.possibly_truncated ? " · 上限に到達（総数不明）" : " · OS列挙分"));
    recordFdHistory(d);
    renderFdSummary();
  } catch (error) {
    if (request !== fdRequest || !sameSelection(selection)) return;
    fdData = null;
    setFdLive(false);
    recordFdHistory(null);
    setText("fd-status", selectedLabel(selection) + " · " + error.message);
    renderFdSummary();
  } finally {
    if (request === fdRequest) {
      fdBusy = false;
      updateAnalysisButtons();
    }
  }
}

function inspectSocketFd(fd) {
  const field = element("network-fd-filter");
  if (!field) return;
  field.value = String(fd);
  const filter = element("network-filter");
  if (filter) filter.value = "all";
  renderNetworkRows();
  loadNetwork();
  element("network-inspector")?.scrollIntoView({block:"start"});
}

async function selectPid(self = false) {
  const request = ++pidRequest;
  setText("analysis-pid-status", "検索中…");
  try {
    let pid = Number(element("analysis-pid-input")?.value);
    if (self) {
      const info = await fetchApi("/api/debug/server");
      if (!info.ok) throw new Error("サーバーPIDを取得できません");
      pid = info.data.pid;
    }
    if (request !== pidRequest) return;
    if (!Number.isInteger(pid) || pid < 1 || pid > 2147483647) throw new Error("正しいPIDを入力してください");
    const response = await fetchApi("/api/processes/" + pid);
    if (request !== pidRequest) return;
    if (!response.ok) throw new Error(analysisError(response.status));
    if (response.data.pid !== pid) throw new Error("PID不一致");
    const input = element("analysis-pid-input");
    if (input) input.value = String(pid);
    selectProcess(response.data);
    setText("analysis-pid-status", "選択済み: " + response.data.name);
  } catch (error) {
    if (request === pidRequest) setText("analysis-pid-status", error.message);
  }
}

function initializeAnalysis() {
  window.addEventListener("imc-selection-changed", resetAnalysisSelection);
  element("regions-load")?.addEventListener("click", () => loadRegions());
  element("regions-prev")?.addEventListener("click", () => {
    if (regionBack.length) loadRegions(regionBack.at(-1), regionBack.slice(0, -1));
  });
  element("regions-next")?.addEventListener("click", () => {
    if (regionData?.next_cursor) loadRegions(regionData.next_cursor, [...regionBack, regionData.cursor]);
  });
  element("regions-filter")?.addEventListener("change", renderRegionRows);
  element("network-load")?.addEventListener("click", loadNetwork);
  element("network-filter")?.addEventListener("change", renderNetworkRows);
  element("network-fd-filter")?.addEventListener("input", renderNetworkRows);
  element("fd-load")?.addEventListener("click", loadFds);
  element("fd-filter")?.addEventListener("change", () => { fdPage=0; renderFdRows(); });
  element("fd-prev")?.addEventListener("click", () => { fdPage--; renderFdRows(); });
  element("fd-next")?.addEventListener("click", () => { fdPage++; renderFdRows(); });
  element("fd-live")?.addEventListener("click", () => {
    setFdLive(!fdLive);
    if (fdLive) loadFds();
  });
  element("fd-clear-history")?.addEventListener("click", () => { fdHistory = []; renderFdHistory(); });
  setInterval(() => { if (fdLive && !document.hidden) loadFds(); }, 5000);
  element("analysis-pid-find")?.addEventListener("click", () => selectPid(false));
  element("analysis-self")?.addEventListener("click", () => selectPid(true));
  element("analysis-pid-input")?.addEventListener("keydown", event => {
    if (event.key === "Enter") selectPid(false);
  });
  resetAnalysisSelection();
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", initializeAnalysis, { once: true });
} else initializeAnalysis();
