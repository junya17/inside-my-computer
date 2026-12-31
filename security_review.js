"use strict";

const REVIEW_LIMIT = 200;
const REVIEW_MAX_GAP = 15000;
const REVIEW_PROCESS_LIMIT = 8192;
const REVIEW_SOCKET_LIMIT = 512;
const reviewState = {
  process:{live:false,busy:false,request:0,previous:null,current:null},
  network:{live:false,busy:false,request:0,previous:null,current:null}
};
let reviewEvents = [];
let reviewDropped = 0;

function reviewPid(value) {
  return Number.isSafeInteger(value) && value >= 0 && value <= 2147483647;
}

function reviewProcessSnapshot(data) {
  if (!data || !Number.isFinite(data.sample_monotonic_ms) || !Number.isFinite(data.sampled_at) ||
      !Array.isArray(data.processes) || !data.processes.length ||
      data.processes.length > REVIEW_PROCESS_LIMIT || data.process_count !== data.processes.length) throw new Error("プロセス観測データが不正です");
  const rows = new Map();
  for (const r of data.processes) {
    if (!reviewPid(r.pid) || rows.has(r.pid) ||
        !(r.create_time === null || Number.isFinite(r.create_time) && r.create_time >= 0) ||
        !(r.name === null || typeof r.name === "string" && r.name.length <= 512) ||
        !(r.ppid === null || reviewPid(r.ppid))) throw new Error("プロセス観測データが不正です");
    rows.set(r.pid,{pid:r.pid,created:r.create_time,name:r.name,ppid:r.ppid});
  }
  return {time:data.sample_monotonic_ms,wall:data.sampled_at,rows};
}

function reviewProcessChanges(previous,current) {
  const events = [];
  for (const r of current.rows.values()) {
    if (r.created === null) continue;
    const old = previous.rows.get(r.pid);
    const name = r.name ?? "名称不明";
    const event = (kind,candidate,evidence) => events.push({source:"process",kind,candidate,
      pid:r.pid,created:r.created,wall:current.wall,evidence});
    if (!old) event("new_process",false,name+" · 新規観測");
    else if (old.created !== null && old.created !== r.created)
      event("pid_reused",false,(old.name??"名称不明")+" → "+name+" · 作成時刻変化");
    else if (old.created === r.created) {
      if (old.name !== null && r.name !== null && old.name !== r.name)
        event("name_changed",true,old.name+" → "+r.name);
      if (old.ppid !== null && r.ppid !== null && old.ppid !== r.ppid)
        event("parent_changed",true,name+" · PPID "+old.ppid+" → "+r.ppid);
    }
  }
  return events;
}

function reviewNetworkSnapshot(d,selection) {
  if (!d || d.pid !== selection.pid || d.create_time !== selection.createTime ||
      !Number.isFinite(d.sample_monotonic_ms) || !Number.isFinite(d.sampled_at) ||
      typeof d.possibly_truncated !== "boolean" || !Array.isArray(d.observations) ||
      !Number.isSafeInteger(d.socket_count) || d.socket_count < 0 || d.socket_count > REVIEW_SOCKET_LIMIT ||
      !Number.isSafeInteger(d.enumerated_count) || d.enumerated_count < d.socket_count ||
      (!d.possibly_truncated && d.enumerated_count !== d.socket_count) ||
      d.observations.length > d.socket_count) throw new Error("通信観測データが不正です");
  const rows = new Map();
  for (const r of d.observations) {
    if (!(r.kind==="global_remote" && r.scope==="global_unicast" && ["TCP","UDP"].includes(r.protocol) ||
        r.kind==="non_loopback_listener" && ["global_unicast","non_global","wildcard","link_local","multicast"].includes(r.scope) && r.protocol==="TCP") ||
        typeof r.address !== "string" || !r.address.length || r.address.length>128 ||
        !Number.isInteger(r.port) || r.port<0 || r.port>65535) throw new Error("通信観測データが不正です");
    const key=JSON.stringify([r.kind,r.protocol,r.address,r.port]);
    if (rows.has(key)) throw new Error("通信観測データが不正です");
    rows.set(key,{kind:r.kind,protocol:r.protocol,scope:r.scope,address:r.address,port:r.port});
  }
  return {time:d.sample_monotonic_ms,wall:d.sampled_at,pid:d.pid,created:d.create_time,rows,
    partial:d.possibly_truncated,socketCount:d.socket_count,enumerated:d.enumerated_count};
}

function reviewEndpoint(r) {
  return (r.address.includes(":") ? "["+r.address+"]" : r.address)+":"+r.port;
}

function reviewNetworkChanges(previous,current) {
  if (previous.partial || current.partial || previous.pid !== current.pid || previous.created !== current.created) return [];
  return [...current.rows].filter(([key])=>!previous.rows.has(key)).map(([,r])=>({
    source:"network",kind:r.kind,candidate:true,pid:current.pid,created:current.created,wall:current.wall,
    evidence:r.protocol+" "+reviewEndpoint(r)+" · "+r.scope
  }));
}

function appendReviewEvents(events) {
  const count=reviewEvents.length+events.length;
  reviewDropped += Math.max(0,count-REVIEW_LIMIT);
  reviewEvents = [...reviewEvents,...events].slice(-REVIEW_LIMIT);
}

function reviewObserve(source,current) {
  const state=reviewState[source];
  const previous=state.previous;
  state.current=current;
  const gap=previous ? current.time-previous.time : null;
  if (current.partial) {
    state.previous=null;
    return "部分取得（比較なし）";
  }
  if (gap===0) return "同じサンプル（比較なし）";
  state.previous=current;
  if (gap===null || gap<0 || gap>REVIEW_MAX_GAP) return "基準値（比較なし）";
  const events=source==="process" ? reviewProcessChanges(previous,current) : reviewNetworkChanges(previous,current);
  appendReviewEvents(events);
  return events.length+"件の変化を観測";
}

const REVIEW_LABELS={new_process:"プロセス新規観測",pid_reused:"PID再利用候補",
  name_changed:"名称変更",parent_changed:"親PID変更",
  global_remote:"グローバル通信先",non_loopback_listener:"非ループバックListen"};
function reviewButtons() {
  for(const source of ["process","network"]) {
    const b=element("review-"+source+"-live");
    if(b) {
      b.textContent=(source==="process"?"全体のプロセス観測 ":"選択PIDの通信観測 ")+(reviewState[source].live?"ON":"OFF");
      b.setAttribute("aria-pressed",String(reviewState[source].live));
      b.disabled=source==="network"&&!selectionSnapshot();
    }
  }
}

function renderReview() {
  const process=reviewState.process.current,network=reviewState.network.current;
  setText("review-process-count",process?process.rows.size+" 件（識別不明 "+[...process.rows.values()].filter(r=>r.created===null).length+"）":"—");
  setText("review-candidate-count",String(reviewEvents.filter(r=>r.candidate).length));
  const rows=network?[...network.rows.values()]:[];
  for(const [kind,id] of [["global_remote","review-remote-count"],["non_loopback_listener","review-listen-count"]])
    setText(id,network?String(rows.filter(r=>r.kind===kind).length)+(network.partial?" (部分)":""):"—");
  const sockets=element("review-network-table");
  if(sockets) {
    sockets.replaceChildren();
    for(const r of rows) sockets.appendChild(rowFor([REVIEW_LABELS[r.kind],r.protocol,reviewEndpoint(r),r.scope]));
  }
  const events=element("review-event-table");
  const filter=element("review-filter")?.value??"all";
  const filtered=reviewEvents.filter(r=>filter==="all" || filter==="candidate"&&r.candidate || filter===r.source);
  setText("review-event-count",filtered.length+" / "+reviewEvents.length+" 件（上限200 · 廃棄 "+reviewDropped+"）");
  if(events) {
    events.replaceChildren();
    for(const r of filtered.slice().sort((a,b)=>b.wall-a.wall)){
      const row=rowFor([new Date(r.wall*1000).toLocaleTimeString(),(r.candidate?"候補 · ":"観測 · ")+REVIEW_LABELS[r.kind],r.pid,
        Number.isFinite(r.created)?new Date(r.created*1000).toLocaleString():"—",r.evidence]);
      row.children[1].className=r.candidate?"review-candidate":"review-observed";
      events.appendChild(row);
    }
  }
  reviewButtons();
}

function stopReview(source,status="観測停止") {
  const state=reviewState[source];
  ++state.request;
  state.live=false;state.busy=false;state.previous=null;state.current=null;
  setText("review-"+source+"-status",(source==="network"?selectedLabel(selectionSnapshot())+" · ":"")+status);
  renderReview();
}

function clearReview() {
  reviewEvents=[];reviewDropped=0;
  if(typeof window!=="undefined")window.dispatchEvent(new Event("imc-timeline-reset"));
  stopReview("process","履歴消去");
  stopReview("network","履歴消去");
}

async function loadReview(source) {
  const state=reviewState[source];
  const selection=source==="network"?selectionSnapshot():null;
  if(!state.live||state.busy||document.hidden||source==="network"&&!selection)return;
  const request=++state.request;
  state.busy=true;
  try{
    const query=selection?new URLSearchParams({create_time:String(selection.createTime)}):null;
    const response=await fetchApi(selection?"/api/processes/"+selection.pid+"/review-network?"+query:"/api/process-tree");
    if(request!==state.request||selection&&!sameSelection(selection))return;
    if(!response.ok)throw new Error(analysisError(response.status));
    const current=selection?reviewNetworkSnapshot(response.data,selection):reviewProcessSnapshot(response.data);
    const outcome=reviewObserve(source,current);
    setText("review-"+source+"-status",(selection?selectedLabel(selection)+" · ":"")+
      new Date(current.wall*1000).toLocaleTimeString()+" · "+outcome);
  }catch(error){
    if(request!==state.request||selection&&!sameSelection(selection))return;
    stopReview(source,error.message);
  }finally{
    if(request===state.request){state.busy=false;renderReview();}
  }
}

function initializeReview(){
  for(const source of ["process","network"]) element("review-"+source+"-live")?.addEventListener("click",()=>{
    if(reviewState[source].live)stopReview(source);
    else{reviewState[source].live=true;reviewButtons();loadReview(source);}
  });
  element("review-clear")?.addEventListener("click",clearReview);
  element("review-filter")?.addEventListener("change",renderReview);
  window.addEventListener("imc-selection-changed",()=>{
    // Erase old target's network endpoint history; global process observation stays independent.
    reviewEvents=reviewEvents.filter(r=>r.source!=="network");
    if(typeof window!=="undefined")window.dispatchEvent(new Event("imc-timeline-reset"));
    stopReview("network","観測待ち");
  });
  document.addEventListener("visibilitychange",()=>{
    if(document.hidden)for(const source of ["process","network"])if(reviewState[source].live)stopReview(source);
  });
  setInterval(()=>{for(const source of ["process","network"])loadReview(source);},5000);
  renderReview();
}
if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",initializeReview,{once:true});
else initializeReview();
