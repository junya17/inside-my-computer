"use strict";

let aiEvidence=null;
let aiBusy=false;
let aiRequest=0;
const AI_MODELS=["qwen2.5:3b","qwen2.5-coder:3b","llama3.2:3b"];
const AI_CATEGORIES={cpu_workload:"CPU負荷",memory_growth:"メモリ増加",network_activity:"通信活動",
  process_changes:"プロセス変化",fd_growth:"FD増加",insufficient_evidence:"根拠不足"};
const AI_CHECKS={inspect_cpu:["CPU・スレッドを確認","#process-inspector"],inspect_memory:["メモリマップを確認","#memory-map-inspector"],
  inspect_fd:["FDを確認","#fd-inspector"],inspect_network:["通信ソケットを確認","#network-inspector"],
  inspect_process_tree:["親子関係を確認","#process-tree"],collect_more:["追加の観測を取得","#event-timeline"]};
const AI_EVENT_KEYS={process:{appeared:"appeared",disappeared:"disappeared",replaced:"pid_replaced"},
  security:{name_changed:"name_changed",parent_changed:"parent_changed",global_remote:"global_remote",non_loopback_listener:"listener"},
  growth:{rss:"rss_growth",fd:"fd_growth"}};

function buildAiEvidence(data,index){
  if(!data||!Array.isArray(data.points)||!Number.isInteger(index)||index<0||index>=data.points.length)return null;
  const historyAvailable=data.historyAvailable===true,lifecycleAvailable=data.lifecycleAvailable===true;
  const buckets=[];
  for(let i=Math.max(0,index-2);i<=Math.min(data.points.length-1,index+2);i++){
    const p=data.points[i],samples=historyAvailable?p.sample_count:0;
    const metric=k=>samples>0&&Number.isFinite(p[k])?p[k]:null;
    const b={offset:i-index,seconds:Math.round((p.end-p.start)*1000)/1000,samples,
      cpu:metric("cpu"),ram:metric("memory"),disk_read:metric("disk_read_speed"),disk_write:metric("disk_write_speed"),
      network_rx:metric("network_download_speed"),network_tx:metric("network_upload_speed"),
      appeared:lifecycleAvailable?0:null,disappeared:lifecycleAvailable?0:null,pid_replaced:lifecycleAvailable?0:null,
      name_changed:0,parent_changed:0,global_remote:0,listener:0,rss_growth:0,fd_growth:0};
    for(const e of data.events??[]){
      if(e.wall<p.start||e.wall>=p.end||!Object.hasOwn(AI_EVENT_KEYS,e.source))continue;
      const map=AI_EVENT_KEYS[e.source];
      if(Object.hasOwn(map,e.kind)&&b[map[e.kind]]!==null)b[map[e.kind]]++;
    }
    buckets.push(b);
  }
  return {version:1,history_available:historyAvailable,lifecycle_available:lifecycleAvailable,buckets};
}

function aiButtons(){
  const consent=element("ai-consent"),run=element("ai-run");
  if(consent)consent.disabled=!aiEvidence||aiBusy;
  if(run)run.disabled=!aiEvidence||aiBusy||!consent?.checked;
  setAnalysisButton("ai-preview",aiBusy);
}

function clearAi(status="分析待ち"){
  ++aiRequest;
  aiEvidence=null;aiBusy=false;
  const consent=element("ai-consent");if(consent)consent.checked=false;
  const result=element("ai-result");if(result)result.hidden=true;
  setText("ai-evidence","先にEvent Timelineの選択区間を確認してください。");
  setText("ai-summary","");
  for(const id of ["ai-observations","ai-hypotheses","ai-checks","ai-limitations"])element(id)?.replaceChildren();
  setText("ai-status",status);aiButtons();
}

function previewAi(){
  if(aiBusy)return;
  clearAi();
  aiEvidence=buildAiEvidence(typeof timelineData==="undefined"?null:timelineData,
                           typeof timelineIndex==="undefined"?0:timelineIndex);
  if(!aiEvidence){setText("ai-status","時間軸を取得してください");return;}
  setText("ai-evidence",JSON.stringify(aiEvidence,null,2));
  setText("ai-status","送信前の集計を確認してください");
  aiButtons();
}

// Facts come from the already-consented buckets, never from model-generated text.
function aiObservationRows(evidence){
  const metric=(v,suffix)=>Number.isFinite(v)?v.toFixed(1)+suffix:"未取得";
  const count=v=>v==null?"未取得":String(v);
  return evidence.buckets.map(b=>{
    const label=b.offset===0?"選択区間":(b.offset>0?"+":"")+b.offset+" 区間";
    return label+" ("+b.seconds+"秒・"+b.samples+"サンプル) · CPU "+metric(b.cpu,"%")+
      " / RAM "+metric(b.ram,"%")+" · Disk R/W "+metric(b.disk_read,"")+"/"+metric(b.disk_write,"")+
      " · Network Rx/Tx "+metric(b.network_rx,"")+"/"+metric(b.network_tx,"")+" MiB/s · 出現/消失 "+
      count(b.appeared)+"/"+count(b.disappeared)+" · RSS/FD増加候補 "+b.rss_growth+"/"+b.fd_growth;
  });
}

function renderAiResult(data){
  // Model strings are untrusted text, not HTML or commands.
  const wrapper=element("ai-result");
  const result=data.result;
  const observations=element("ai-observations");
  if(observations){
    observations.replaceChildren();
    for(const text of aiObservationRows(data.evidence)){
      const li=document.createElement("li");li.textContent=text;observations.appendChild(li);
    }
  }
  setText("ai-summary",result.summary);
  const hypotheses=element("ai-hypotheses");
  if(hypotheses){
    hypotheses.replaceChildren();
    for(const h of result.hypotheses){
      const box=document.createElement("div");box.className="ai-hypothesis";
      const heading=document.createElement("strong");heading.textContent=(AI_CATEGORIES[h.category]??"仮説")+" · 信頼度（未校正） "+(h.confidence==="medium"?"中":"低");
      const reason=document.createElement("p");reason.textContent=h.reason;
      const evidence=document.createElement("p");evidence.className="description";evidence.textContent="参照区間（選択区間=0）: "+h.evidence_offsets.join(", ");
      box.append(heading,reason,evidence);hypotheses.appendChild(box);
    }
  }
  const checks=element("ai-checks");
  if(checks){
    checks.replaceChildren();
    for(const check of new Set(result.checks)){
      if(!Object.hasOwn(AI_CHECKS,check))continue;
      const [label,href]=AI_CHECKS[check],li=document.createElement("li"),a=document.createElement("a");
      a.href=href;a.textContent=label;li.appendChild(a);checks.appendChild(li);
    }
  }
  const limitations=element("ai-limitations");
  if(limitations){
    limitations.replaceChildren();
    for(const text of new Set(result.limitations)){const li=document.createElement("li");li.textContent=text;limitations.appendChild(li);}
  }
  if(wrapper)wrapper.hidden=false;
}

async function runAi(){
  const consent=element("ai-consent");
  if(!aiEvidence||aiBusy||!consent?.checked)return;
  const model=element("ai-model")?.value;
  if(!AI_MODELS.includes(model))return;
  const request=++aiRequest,evidence=aiEvidence;
  aiBusy=true;consent.checked=false;
  const result=element("ai-result");if(result)result.hidden=true;
  setText("ai-status","ローカルOllamaで分析中（最大60秒程度）…");aiButtons();
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),65000);
  try{
    const response=await fetch("/api/ai/analyze",{method:"POST",headers:{"Content-Type":"application/json","X-IMC-Intent":"local-analysis"},
      body:JSON.stringify({model,consent:true,evidence}),cache:"no-store",signal:controller.signal});
    if(request!==aiRequest)return;
    if(!response.ok)throw new Error(({403:"同一オリジン制限",422:"集計データが不正",429:"別のAI分析が実行中",
      503:"Ollamaまたはローカルモデルを確認してください",504:"分析タイムアウト",502:"モデルの応答形式が不正"})[response.status]??"分析できません");
    const data=await response.json();
    if(request!==aiRequest)return;
    if(data.model!==model||data.status!=="unverified_hypotheses"||JSON.stringify(data.evidence)!==JSON.stringify(evidence))
      throw new Error("分析の対応情報が不一致");
    renderAiResult(data);
    setText("ai-status",model+" · AIの仮説（未検証）");
  }catch(error){
    if(request===aiRequest)setText("ai-status",error.name==="AbortError"?"分析タイムアウト":error.message);
  }finally{
    clearTimeout(timer);
    if(request===aiRequest){aiBusy=false;aiButtons();}
  }
}

function initializeAi(){
  element("ai-preview")?.addEventListener("click",previewAi);
  element("ai-clear")?.addEventListener("click",()=>clearAi("結果を消去"));
  element("ai-consent")?.addEventListener("change",aiButtons);
  element("ai-model")?.addEventListener("change",()=>clearAi("モデル変更：集計を再確認"));
  element("ai-run")?.addEventListener("click",runAi);
  window.addEventListener("imc-timeline-reset",()=>clearAi("時間軸変更：集計を再確認"));
  window.addEventListener("imc-timeline-cursor",()=>clearAi("時間軸変更：集計を再確認"));
  aiButtons();
}
if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",initializeAi,{once:true});
else initializeAi();
