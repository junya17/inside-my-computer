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
  if (!networkData) return;
  const filter = element("network-filter")?.value || "all";
  for (const item of networkData.sockets.filter(s => socketMatches(s, filter))) {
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
