"use strict";

const TREE_PAGE_SIZE = 100;
const TREE_EVENT_PAGE_SIZE = 50;
const GRAPH_CHILD_PAGE_SIZE = 4;
const GRAPH_GRANDCHILD_PREVIEW = 2;
let treeData = null;
let treeRunning = true;
let treeBusy = false;
let treePage = 0;
let treeEventPage = 0;
let treeCollapsed = new Set();
let treeSelectionRequest = 0;
let graphFocus = null;
let graphChildPage = 0;

function treeIdentity(row) {
  return row.pid + ":" + (row.create_time ?? "?");
}

// Build a forest from non-atomic metadata. Never trust PPID alone as proof
// of identity, and break cycles defensively without recursive traversal.
function buildProcessForest(processes) {
  const nodes = new Map([...processes].sort((a, b) => a.pid - b.pid).map(p => [p.pid, p]));
  const parent = new Map();
  for (const p of nodes.values()) {
    const candidate = nodes.get(p.ppid);
    if (p.ppid > 0 && p.ppid !== p.pid && candidate &&
        Number.isFinite(candidate.create_time) && Number.isFinite(p.create_time) &&
        candidate.create_time <= p.create_time) {
      parent.set(p.pid, candidate.pid);
    }
  }
  const settled = new Set();
  for (const pid of nodes.keys()) {
    const visited = new Set();
    let cursor = pid;
    while (parent.has(cursor) && !settled.has(cursor)) {
      if (visited.has(cursor)) {
        parent.delete(cursor);
        break;
      }
      visited.add(cursor);
      cursor = parent.get(cursor);
    }
    for (const v of visited) settled.add(v);
    settled.add(cursor);
  }
  const children = new Map([...nodes.keys()].map(pid => [pid, []]));
  const roots = [];
  for (const pid of nodes.keys()) {
    if (parent.has(pid)) children.get(parent.get(pid)).push(pid);
    else roots.push(pid);
  }
  return {nodes, parent, children, roots};
}

function flattenProcessForest(forest, collapsed, query = "") {
  const search = query.trim().toLowerCase();
  let included = null;
  if (search) {
    included = new Set();
    for (const row of forest.nodes.values()) {
      if (!String(row.pid).includes(search) && !(row.name ?? "").toLowerCase().includes(search)) continue;
      let pid = row.pid;
      while (pid !== undefined && !included.has(pid)) {
        included.add(pid);
        pid = forest.parent.get(pid);
      }
    }
  }
  const stack = [...forest.roots].reverse().map(pid => ({pid, depth:0}));
  const output = [];
  while (stack.length) {
    const {pid, depth} = stack.pop();
    if (included && !included.has(pid)) continue;
    const row = forest.nodes.get(pid);
    const children = forest.children.get(pid);
    const folded = !included && collapsed.has(treeIdentity(row));
    output.push({row, depth, folded, childCount: children.length, linked: forest.parent.has(pid)});
    if (!folded) {
      for (let i = children.length - 1; i >= 0; i--) stack.push({pid: children[i], depth: depth + 1});
    }
  }
  return output;
}

// A bounded neighborhood of the same validated forest as the table.
function graphRoot(forest) {
  const roots = forest.roots.map(pid => forest.nodes.get(pid));
  return roots.find(p => p.pid === 1 && Number.isFinite(p.create_time)) ??
    roots.find(p => Number.isFinite(p.create_time)) ?? null;
}

function graphNeighborhood(forest, focus, page = 0) {
  if (!focus) return {state: "empty"};
  const center = forest.nodes.get(focus.pid);
  if (!center) return {state: "missing"};
  if (!Number.isFinite(center.create_time)) return {state: "unknown"};
  if (center.create_time !== focus.create_time) return {state: "reused"};
  const parent = forest.nodes.get(forest.parent.get(center.pid)) ?? null;
  const direct = forest.children.get(center.pid);
  const lastPage = Math.max(0, Math.ceil(direct.length / GRAPH_CHILD_PAGE_SIZE) - 1);
  const childPage = Math.max(0, Math.min(page, lastPage));
  const children = direct.slice(childPage * GRAPH_CHILD_PAGE_SIZE, (childPage + 1) * GRAPH_CHILD_PAGE_SIZE).map(pid => {
    const grandchildren = forest.children.get(pid);
    return {node: forest.nodes.get(pid), totalChildren: grandchildren.length,
      preview: grandchildren.slice(0, GRAPH_GRANDCHILD_PREVIEW).map(id => forest.nodes.get(id))};
  });
  return {state: "ok", center, parent, children, totalChildren: direct.length, page: childPage, lastPage};
}

function graphSelectedRow(forest) {
  if (typeof selectedProcessPid === "undefined" || typeof selectedProcessCreateTime === "undefined") return null;
  const p = forest.nodes.get(selectedProcessPid);
  return p && Number.isFinite(p.create_time) && p.create_time === selectedProcessCreateTime ? p : null;
}

function showGraphProcess(p, jump = false) {
  if (!p || !Number.isFinite(p.create_time)) return;
  graphFocus = {pid: p.pid, create_time: p.create_time};
  graphChildPage = 0;
  renderRelationshipGraph();
  if (jump) element("process-graph")?.scrollIntoView({block: "start"});
}

function graphElement(tag, className, value = null) {
  const el = document.createElement(tag);
  el.className = className;
  if (value !== null) el.textContent = value;
  return el;
}

function graphNode(p, forest, center = false) {
  const node = graphElement(center ? "div" : "button", "graph-node" + (center ? " graph-center" : ""));
  const title = p.name ?? "（名前不明）";
  node.dataset.graphFocus = treeIdentity(p);
  if (center) {
    node.tabIndex = -1;
    node.setAttribute("aria-label", "中心: " + title + " PID " + p.pid);
  } else {
    node.type = "button";
    node.setAttribute("aria-label", title + " PID " + p.pid + " を中心に表示");
    node.addEventListener("click", () => showGraphProcess(p));
  }
  node.title = title + " · PID " + p.pid;
  node.appendChild(graphElement("span", "graph-node-title", title));
  const count = forest.children.get(p.pid)?.length ?? 0;
  node.appendChild(graphElement("span", "graph-node-detail", "PID " + p.pid + " · 子 " + count));
  return node;
}

function renderRelationshipGraph() {
  const diagram = element("graph-diagram");
  if (!diagram) return;
  const forest = buildProcessForest(treeData?.processes ?? []);
  const selected = graphSelectedRow(forest);
  element("graph-selection").disabled = !selected;
  element("graph-root").disabled = !graphRoot(forest);
  if (!graphFocus && treeData) {
    const initial = selected ?? graphRoot(forest);
    if (initial) graphFocus = {pid: initial.pid, create_time: initial.create_time};
  }
  const status = graphNeighborhood(forest, graphFocus, graphChildPage);
  const paging = element("graph-pagination");
  const inspect = element("graph-inspect");
  const active = document.activeElement?.dataset?.graphFocus;
  diagram.replaceChildren();
  inspect.disabled = status.state !== "ok" || status.center.pid <= 0;
  paging.hidden = true;
  if (!treeData || status.state !== "ok") {
    const reason = !treeData ? "利用可能なサンプルがありません" : {
      empty: "識別可能なプロセスがありません",
      missing: "中心PIDが今回の一覧にありません（終了など）",
      unknown: "中心PIDの識別情報が未取得です",
      reused: "中心PIDの作成時刻が変化しました（PID再利用）",
    }[status.state];
    setText("graph-status", reason);
    diagram.appendChild(graphElement("p", "graph-missing", reason + "。一覧またはルートから選び直せます。"));
    return;
  }
  graphChildPage = status.page;
  const centerName = status.center.name ?? "（名前不明）";
  setText("graph-status", centerName + " · PID " + status.center.pid + " · 子 " + status.totalChildren + " · " +
    new Date(treeData.observed_at * 1000).toLocaleTimeString());
  const spine = graphElement("div", "graph-spine");
  if (status.parent) {
    spine.appendChild(graphElement("span", "graph-caption", "親プロセス"));
    spine.appendChild(graphNode(status.parent, forest));
    spine.appendChild(graphElement("div", "graph-line"));
  } else {
    const parentLabel = status.center.ppid === 0 ? "親リンクなし（PPID 0）" :
      status.center.ppid === null ? "親PID不明" : "親リンク未確立 · PPID " + status.center.ppid;
    spine.appendChild(graphElement("div", "graph-parent-unlinked", parentLabel));
  }
  spine.appendChild(graphElement("span", "graph-caption", "中心プロセス"));
  spine.appendChild(graphNode(status.center, forest, true));
  diagram.appendChild(spine);
  if (status.children.length) {
    diagram.appendChild(graphElement("div", "graph-line graph-child-line"));
    const childRow = graphElement("div", "graph-child-row");
    for (const entry of status.children) {
      const branch = graphElement("div", "graph-branch");
      branch.appendChild(graphNode(entry.node, forest));
      if (entry.preview.length) {
        const grandchildren = graphElement("div", "graph-grandchildren");
        for (const p of entry.preview) {
          const wrap = graphElement("div", "graph-grandchild");
          wrap.appendChild(graphNode(p, forest));
          grandchildren.appendChild(wrap);
        }
        if (entry.totalChildren > entry.preview.length) {
          grandchildren.appendChild(graphElement("p", "graph-more", "他 " +
            (entry.totalChildren - entry.preview.length) + " 件 · 親ノードから表示"));
        }
        branch.appendChild(grandchildren);
      }
      childRow.appendChild(branch);
    }
    diagram.appendChild(childRow);
  } else {
    spine.appendChild(graphElement("p", "graph-empty", "今回の観測でリンクされた子プロセスなし"));
  }
  paging.hidden = status.totalChildren <= GRAPH_CHILD_PAGE_SIZE;
  setText("graph-page", status.totalChildren ? (status.page * GRAPH_CHILD_PAGE_SIZE + 1) + "–" +
    Math.min(status.totalChildren, (status.page + 1) * GRAPH_CHILD_PAGE_SIZE) + " / " + status.totalChildren + " 子" : "0 子");
  element("graph-prev").disabled = status.page <= 0;
  element("graph-next").disabled = status.page >= status.lastPage;
  if (active) {
    const target = [...diagram.querySelectorAll("[data-graph-focus]")].find(el => el.dataset.graphFocus === active);
    target?.focus({preventScroll: true});
  }
}

function graphCurrentProcess() {
  const forest = buildProcessForest(treeData?.processes ?? []);
  const model = graphNeighborhood(forest, graphFocus, graphChildPage);
  return model.state === "ok" ? model.center : null;
}

function treeTime(seconds) {
  return Number.isFinite(seconds) ? new Date(seconds * 1000).toLocaleString() : "—";
}

function treeCell(row, text) {
  const td = document.createElement("td");
  td.textContent = String(text ?? "—");
  row.appendChild(td);
  return td;
}

function treeButton(text, label, css, callback) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = css;
  button.textContent = text;
  button.setAttribute("aria-label", label);
  button.addEventListener("click", callback);
  return button;
}

function treePagination(prefix, page, length, pageSize) {
  const total = Math.max(1, Math.ceil(length / pageSize));
  const clamped = Math.max(0, Math.min(page, total - 1));
  setText(prefix + "-page", length ? (clamped * pageSize + 1) + "–" +
    Math.min(length, (clamped + 1) * pageSize) + " / " + length : "0 件");
  element(prefix + "-prev").disabled = clamped <= 0;
  element(prefix + "-next").disabled = clamped >= total - 1;
  return clamped;
}

function renderProcessTree() {
  const body = element("tree-rows");
  if (!body) return;
  const forest = buildProcessForest(treeData?.processes ?? []);
  const search = element("tree-search").value;
  const visible = flattenProcessForest(forest, treeCollapsed, search);
  const valid = new Set([...forest.nodes.values()].map(treeIdentity));
  treeCollapsed = new Set([...treeCollapsed].filter(key => valid.has(key)));
  treePage = treePagination("tree", treePage, visible.length, TREE_PAGE_SIZE);
  // Restore the focused row action after periodic DOM replacement.
  const oldFocus = document.activeElement?.dataset?.treeFocus;
  let newFocus = null;
  const fragment = document.createDocumentFragment();
  for (const item of visible.slice(treePage * TREE_PAGE_SIZE, (treePage + 1) * TREE_PAGE_SIZE)) {
    const p = item.row;
    const tr = document.createElement("tr");
    const cell = treeCell(tr, "");
    cell.className = "tree-name-cell";
    const label = document.createElement("span");
    label.className = "tree-name";
    label.style.paddingInlineStart = Math.min(item.depth, 12) * 14 + "px";
    const name = p.name ?? "（名前不明）";
    const toggle = treeButton(item.childCount ? (item.folded ? "▸" : "▾") : "·",
      name + (item.folded ? "を展開" : "を折りたたむ"), "tree-toggle", () => {
        const key = treeIdentity(p);
        if (treeCollapsed.has(key)) treeCollapsed.delete(key); else treeCollapsed.add(key);
        renderProcessTree();
      });
    toggle.disabled = !item.childCount || Boolean(search.trim());
    if (item.childCount) toggle.setAttribute("aria-expanded", String(!item.folded));
    toggle.dataset.treeFocus = treeIdentity(p) + ":toggle";
    label.appendChild(toggle);
    const span = document.createElement("span");
    span.textContent = name + (item.childCount ? " (" + item.childCount + ")" : "");
    span.title = name + " · 深さ " + item.depth;
    label.appendChild(span);
    cell.appendChild(label);
    treeCell(tr, p.pid);
    treeCell(tr, p.ppid === null ? "—" : p.ppid + (!item.linked && p.ppid > 0 ? " (未接続)" : ""));
    treeCell(tr, treeTime(p.create_time));
    const action = treeButton("解析", name + " PID " + p.pid + " を解析",
      "recorded-button tree-inspect", () => inspectTreeProcess(p));
    action.disabled = !Number.isFinite(p.create_time) || p.pid <= 0;
    action.dataset.treeFocus = treeIdentity(p) + ":inspect";
    const diagramButton = treeButton("図", name + " PID " + p.pid + " の関係図を表示",
      "recorded-button tree-inspect", () => showGraphProcess(p, true));
    diagramButton.disabled = !Number.isFinite(p.create_time);
    diagramButton.dataset.treeFocus = treeIdentity(p) + ":graph";
    const actions = graphElement("div", "tree-actions");
    actions.appendChild(diagramButton);
    actions.appendChild(action);
    treeCell(tr, "").appendChild(actions);
    if (oldFocus === diagramButton.dataset.treeFocus) newFocus = diagramButton;
    if (oldFocus === toggle.dataset.treeFocus) newFocus = toggle;
    if (oldFocus === action.dataset.treeFocus) newFocus = action;
    fragment.appendChild(tr);
  }
  body.replaceChildren(fragment);
  if (newFocus && !newFocus.disabled) newFocus.focus({preventScroll:true});
}

function renderTreeEvents() {
  const body = element("tree-events");
  if (!body) return;
  const filter = element("tree-event-filter").value;
  const events = treeData?.events ?? [];
  const filtered = events.filter(event => filter === "all" || filter === event.kind);
  treeEventPage = treePagination("tree-event", treeEventPage, filtered.length, TREE_EVENT_PAGE_SIZE);
  const frag = document.createDocumentFragment();
  const labels = {appeared: "出現", disappeared: "消失", replaced: "PID再利用"};
  for (const event of filtered.slice(treeEventPage * TREE_EVENT_PAGE_SIZE,
    (treeEventPage + 1) * TREE_EVENT_PAGE_SIZE)) {
    const tr = document.createElement("tr");
    treeCell(tr, treeTime(event.observed_at));
    treeCell(tr, labels[event.kind] ?? event.kind).className = "tree-event-" + event.kind;
    treeCell(tr, event.pid);
    const name = event.name ?? "（名前不明）";
    const cell = treeCell(tr, event.kind === "replaced" ?
      (event.previous_name ?? "（名前不明）") + " → " + name : name);
    cell.title = "作成時刻: " + treeTime(event.create_time) +
      (event.kind === "replaced" ? " / 以前: " + treeTime(event.previous_create_time) : "");
    const gap = treeCell(tr, Number.isFinite(event.observation_gap_seconds) ?
      event.observation_gap_seconds.toFixed(1) + " 秒" : "—");
    gap.title = "前回の該当観測: " + treeTime(event.previous_observation_at);
    frag.appendChild(tr);
  }
  body.replaceChildren(frag);
  setText("tree-event-summary", treeData ? "保持 " + events.length + " / " +
    treeData.event_limit + " 件 · 上限による破棄 " + treeData.dropped_events + " 件" +
    (events.length ? "" : " · まだ変化なし") : "—");
}

function renderTreeSummary() {
  setText("tree-count", treeData?.process_count ?? "—");
  setText("tree-unknown", treeData ? treeData.unknown_identity_count + " / " + treeData.partial_metadata_count : "—");
  setText("tree-changes", treeData ? treeData.event_counts.appeared + " / " + treeData.event_counts.disappeared : "—");
  setText("tree-replaced", treeData?.event_counts.replaced ?? "—");
  renderRelationshipGraph();
  renderProcessTree();
  renderTreeEvents();
}

function treeStatus() {
  if (!treeData) return treeRunning ? "利用可能なサンプルがありません" : "表示停止中 · データなし";
  const gap = treeData.previous_gap_seconds;
  return (treeRunning ? "" : "表示停止中 · ") + treeTime(treeData.observed_at) +
    " · 収集 " + treeData.scan_duration_seconds.toFixed(2) + " 秒" +
    (gap === null ? " · 初回基準（イベントなし）" : " · 前回から " + gap.toFixed(1) + " 秒") +
    (gap !== null && gap > 2 * treeData.target_interval_seconds ? " · 観測間隔拡大" : "");
}

async function refreshProcessTree(manual = false) {
  if (treeBusy || (!manual && (!treeRunning || document.hidden))) return;
  treeBusy = true;
  try {
    const response = await fetchApi("/api/process-tree");
    if (!response.ok) throw new Error("プロセス一覧を取得できません");
    if (!treeRunning && !manual) return;
    if (!Array.isArray(response.data?.processes) || !Array.isArray(response.data?.events)) {
      throw new Error("無効なサンプル");
    }
    if (treeData?.sample_monotonic_ms !== response.data.sample_monotonic_ms || manual) {
      treeData = response.data;
      renderTreeSummary();
    }
    setText("tree-status", treeStatus());
  } catch (_) {
    if (!treeRunning && !manual) return;
    treeData = null;
    renderTreeSummary();
    setText("tree-status", (treeRunning ? "" : "表示停止中 · ") + "サンプル取得不可（未取得・期限切れ・通信エラー）");
  } finally {
    treeBusy = false;
  }
}

async function inspectTreeProcess(p) {
  const request = ++treeSelectionRequest;
  const version = processSelectionVersion;
  setText("tree-selection-status", "PID " + p.pid + " を確認中…");
  try {
    const response = await fetchApi("/api/processes/" + p.pid);
    if (request !== treeSelectionRequest || version !== processSelectionVersion) return;
    if (!response.ok || response.data.pid !== p.pid || response.data.create_time !== p.create_time) {
      throw new Error("終了・PID再利用・アクセス制限の可能性");
    }
    selectProcess(response.data);
    element("analysis-pid-input").value = String(p.pid);
    setText("analysis-pid-status", "選択済み: " + response.data.name);
    setText("tree-selection-status", "選択済み: " + response.data.name + " · PID " + p.pid + "（上のProcess Inspectorに反映）");
  } catch (_) {
    if (request === treeSelectionRequest && version === processSelectionVersion) {
      setText("tree-selection-status", "解析対象を確認できません。プロセスの終了・PID再利用・アクセス制限を確認してください。");
    }
  }
}

function initializeProcessTree() {
  element("graph-root").addEventListener("click", () => {
    showGraphProcess(graphRoot(buildProcessForest(treeData?.processes ?? [])));
  });
  element("graph-selection").addEventListener("click", () => {
    showGraphProcess(graphSelectedRow(buildProcessForest(treeData?.processes ?? [])));
  });
  element("graph-inspect").addEventListener("click", () => {
    const p = graphCurrentProcess();
    if (p && p.pid > 0) inspectTreeProcess(p);
  });
  element("graph-prev").addEventListener("click", () => { graphChildPage--; renderRelationshipGraph(); });
  element("graph-next").addEventListener("click", () => { graphChildPage++; renderRelationshipGraph(); });
  element("tree-refresh").addEventListener("click", () => refreshProcessTree(true));
  element("tree-live").addEventListener("click", () => {
    treeRunning = !treeRunning;
    element("tree-live").textContent = "自動更新 " + (treeRunning ? "ON" : "OFF");
    element("tree-live").setAttribute("aria-pressed", String(treeRunning));
    setText("tree-status", treeStatus());
    if (treeRunning) refreshProcessTree();
  });
  element("tree-search").addEventListener("input", () => {treePage = 0; renderProcessTree();});
  element("tree-expand").addEventListener("click", () => {
    treeCollapsed.clear(); treePage = 0; renderProcessTree();
  });
  element("tree-collapse").addEventListener("click", () => {
    treeCollapsed = new Set((treeData?.processes ?? []).map(treeIdentity));
    treePage = 0; renderProcessTree();
  });
  element("tree-prev").addEventListener("click", () => {treePage--; renderProcessTree();});
  element("tree-next").addEventListener("click", () => {treePage++; renderProcessTree();});
  element("tree-event-filter").addEventListener("change", () => {treeEventPage=0; renderTreeEvents();});
  element("tree-event-prev").addEventListener("click", () => {treeEventPage--; renderTreeEvents();});
  element("tree-event-next").addEventListener("click", () => {treeEventPage++; renderTreeEvents();});
  window.addEventListener("imc-selection-changed", () => {
    treeSelectionRequest++;
    setText("tree-selection-status", "解析対象が変更されました。");
    renderRelationshipGraph();
  });
  refreshProcessTree();
  setInterval(refreshProcessTree, 3000);
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", initializeProcessTree, {once:true});
} else initializeProcessTree();
