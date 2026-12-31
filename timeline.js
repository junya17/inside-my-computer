"use strict";

const TIMELINE_POINTS = 360;
const TIMELINE_PAGE = 50;
const TIMELINE_RANGES = [300,900,3600,86400];
const TIMELINE_LANES = {process:"#94a3b8",security:"#fbbf24",growth:"#c084fc"};
const TIMELINE_METRICS = ["cpu","memory","disk_read_speed","disk_write_speed","network_download_speed","network_upload_speed"];
let timelineData = null;
let timelineIndex = 0;
let timelinePage = 0;
let timelinePlayback = null;
let timelineRequest = 0;
let timelineAiVersion = null;
let timelineAiIndex = -1;

function timelineBuckets(start,end) {
  const width = Math.ceil((end-start)/TIMELINE_POINTS);
  return Array.from({length:Math.ceil((end-start)/width)}, (_,i) => ({
    start:start+i*width,end:Math.min(end,start+(i+1)*width),timestamp:(start+i*width+Math.min(end,start+(i+1)*width))/2,
    sample_count:0
  }));
}

function timelineHistory(data,start,end) {
  if (!data || !Number.isFinite(data.start) || !Number.isFinite(data.end) || Math.abs(data.start-start)>0.001 || Math.abs(data.end-end)>0.001 ||
      !Number.isSafeInteger(data.sample_count) || data.sample_count<0 ||
      !Number.isSafeInteger(data.bucket_seconds) || data.bucket_seconds<1 ||
      !Array.isArray(data.points) || !data.points.length || data.points.length>TIMELINE_POINTS)
    throw new Error("Invalid history response");
  let total=0,previous=start;
  const points=data.points.map(p=>{
    if (!p || !Number.isFinite(p.start)||!Number.isFinite(p.end)||Math.abs(p.start-previous)>0.001||
        p.end<=p.start||p.end>end+0.001||!Number.isSafeInteger(p.sample_count)||p.sample_count<0)
      throw new Error("Invalid history bucket");
    const row={start:p.start,end:p.end,timestamp:(p.start+p.end)/2,sample_count:p.sample_count};
    for(const key of TIMELINE_METRICS){
      const value=p[key];
      if(value!==null&&(!Number.isFinite(value)||value<0||(["cpu","memory"].includes(key)&&value>100)))
        throw new Error("Invalid history metric");
      row[key]=p.sample_count?value:null;
    }
    total+=p.sample_count;previous=p.end;
    return row;
  });
  if(Math.abs(previous-end)>0.001||total!==data.sample_count)throw new Error("Incomplete history response");
  return {points,total,bucketSeconds:data.bucket_seconds};
}

function timelineEvents(tree,review,growth,start,end) {
  const items=[];
  const add=(source,wall,pid,created,kind,label,evidence)=>{
    if(!Number.isFinite(wall)||wall<start||wall>=end||!Number.isSafeInteger(pid)||pid<0)return;
    items.push({source,wall,pid,created:Number.isFinite(created)?created:null,kind,label,evidence});
  };
  const kinds={appeared:"新規観測",disappeared:"一覧から消失",replaced:"PID再利用候補"};
  if(Array.isArray(tree?.events)) for(const r of tree.events.slice(0,500)){
    if(!r||!Object.hasOwn(kinds,r.kind))continue;
    add("process",r.observed_at,r.pid,r.create_time,r.kind,kinds[r.kind],typeof r.name==="string"?r.name.slice(0,512):"名称不明");
  }
  // Process appearances already exist in the lifecycle source. Only include
  // candidate transitions from Security Monitor to avoid dual counting.
  for(const r of review.slice(-200)){
    if(!r||!r.candidate||!["name_changed","parent_changed","global_remote","non_loopback_listener"].includes(r.kind))continue;
    const labels={name_changed:"名称変更",parent_changed:"親PID変更",global_remote:"グローバル通信先",non_loopback_listener:"非ループバックListen"};
    add("security",r.wall,r.pid,r.created,r.kind,labels[r.kind],String(r.evidence).slice(0,1024));
  }
  for(const r of growth.slice(-120)){
    if(!r||!["rss","fd"].includes(r.kind)||!Number.isFinite(r.delta)||!Number.isFinite(r.span))continue;
    const value=r.kind==="rss"?(r.delta/1024**2).toFixed(2)+" MiB":r.delta+" FD";
    add("growth",r.wall,r.pid,r.created,r.kind,r.kind==="rss"?"RSS増加候補":"FD増加候補",
      "中央値差 +"+value+" · "+r.span.toFixed(1)+"秒");
  }
  return items.sort((a,b)=>a.wall-b.wall||a.source.localeCompare(b.source)||a.pid-b.pid);
}

function timelineBucketIndex(points,time) {
  // Half-open intervals: exact boundaries belong to the following bucket.
  let lo=0,hi=points.length-1;
  while(lo<=hi){
    const mid=(lo+hi)>>1,p=points[mid];
    if(time<p.start)hi=mid-1;
    else if(time>=p.end)lo=mid+1;
    else return mid;
  }
  return -1;
}

function timelineSegments(points,key){
  const segments=[];let current=[];
  for(const p of points){
    if(p.sample_count>0&&Number.isFinite(p[key]))current.push({time:p.timestamp,value:p[key]});
    else if(current.length){segments.push(current);current=[];}
  }
  if(current.length)segments.push(current);
  return segments;
}

function timelineLastIndex(points,events){
  const last=events.length?timelineBucketIndex(points,events.at(-1).wall):-1;
  for(let i=points.length-1;i>=0;i--)if(points[i].sample_count>0)return Math.max(i,last);
  return Math.max(0,last);
}

function pauseTimeline(){
  if(timelinePlayback!==null)clearInterval(timelinePlayback);
  timelinePlayback=null;
  setText("timeline-play","▶ 再生");
}

function resetTimeline(){
  ++timelineRequest;
  pauseTimeline();
  timelineData=null;timelineIndex=0;timelinePage=0;
  setText("timeline-status","時間軸を再取得してください");
  renderTimeline();
}

function timelineChart(){
  const canvas=element("timeline-chart");
  if(!canvas)return;
  const width=canvas.clientWidth,height=canvas.clientHeight;
  if(width<100||height<260)return;
  const dpr=window.devicePixelRatio||1;
  canvas.width=Math.round(width*dpr);canvas.height=Math.round(height*dpr);
  const ctx=canvas.getContext("2d");if(!ctx)return;
  ctx.setTransform(dpr,0,0,dpr,0,0);ctx.clearRect(0,0,width,height);
  ctx.font="11px Arial, sans-serif";ctx.fillStyle="#aab8c8";
  if(!timelineData){ctx.fillText("時間軸の取得待ち",12,22);return;}
  const {start,end,points,events}=timelineData;
  const left=76,right=12,w=width-left-right;
  const x=t=>left+(t-start)/(end-start)*w;
  const plot=(series,top,bottom,max,label)=>{
    const y=v=>bottom-v/max*(bottom-top);
    ctx.fillStyle="#aab8c8";ctx.textAlign="left";ctx.fillText(label,left,top-5);
    for(const tick of [0,0.5,1]){
      ctx.strokeStyle="#354255";ctx.beginPath();ctx.moveTo(left,y(max*tick));ctx.lineTo(width-right,y(max*tick));ctx.stroke();
      ctx.fillStyle="#aab8c8";ctx.textAlign="right";ctx.fillText((max*tick).toFixed(max<=1?2:0),left-5,y(max*tick)+3);
    }
    ctx.save();ctx.beginPath();ctx.rect(left,top,w,bottom-top);ctx.clip();
    for(const [key,color] of series){
      ctx.strokeStyle=color;ctx.fillStyle=color;ctx.lineWidth=1.5;
      for(const segment of timelineSegments(points,key)){
        if(segment.length===1){ctx.beginPath();ctx.arc(x(segment[0].time),y(segment[0].value),2.5,0,2*Math.PI);ctx.fill();}
        else{ctx.beginPath();segment.forEach((p,i)=>i?ctx.lineTo(x(p.time),y(p.value)):ctx.moveTo(x(p.time),y(p.value)));ctx.stroke();}
      }
    }
    ctx.restore();
  };
  const maxNetwork=Math.max(0.1,...points.flatMap(p=>[p.network_download_speed,p.network_upload_speed].filter(Number.isFinite)));
  plot([["cpu","#50b5ff"],["memory","#a78bfa"]],25,105,100,"CPU / RAM (%)");
  plot([["network_download_speed","#34d399"],["network_upload_speed","#fb7185"]],135,215,maxNetwork,"Network (MiB/s)");
  const laneY={process:245,security:272,growth:299};
  for(const source of Object.keys(laneY)){
    const y=laneY[source];ctx.fillStyle=TIMELINE_LANES[source];ctx.textAlign="right";ctx.fillText(source,left-7,y+4);
    ctx.strokeStyle="#354255";ctx.beginPath();ctx.moveTo(left,y);ctx.lineTo(width-right,y);ctx.stroke();
  }
  for(const e of events){
    ctx.fillStyle=TIMELINE_LANES[e.source];ctx.beginPath();ctx.arc(x(e.wall),laneY[e.source],3,0,2*Math.PI);ctx.fill();
  }
  const cursor=points[timelineIndex];
  if(cursor){
    ctx.strokeStyle="#f4f6fa";ctx.setLineDash([4,4]);ctx.beginPath();ctx.moveTo(x(cursor.timestamp),16);ctx.lineTo(x(cursor.timestamp),310);ctx.stroke();ctx.setLineDash([]);
  }
  const tick=t=>new Date(t*1000).toLocaleString("ja-JP",end-start>=86400?
    {month:"numeric",day:"numeric",hour:"2-digit",minute:"2-digit"}:
    {hour:"2-digit",minute:"2-digit",second:"2-digit"});
  ctx.fillStyle="#aab8c8";ctx.textAlign="left";ctx.fillText(tick(start),left,height-12);
  ctx.textAlign="right";ctx.fillText(tick(end),width-right,height-12);
}

function timelineMetric(v,digits=2){return Number.isFinite(v)?v.toFixed(digits):"—";}

function renderTimeline(){
  if(timelineAiVersion!==timelineData||timelineAiIndex!==timelineIndex){
    timelineAiVersion=timelineData;timelineAiIndex=timelineIndex;
    if(typeof window!=="undefined")window.dispatchEvent(new Event("imc-timeline-cursor"));
  }
  const point=timelineData?.points[timelineIndex];
  const events=timelineData?.events??[];
  const bucketEvents=point?events.filter(r=>r.wall>=point.start&&r.wall<point.end):[];
  setText("timeline-time",point?new Date(point.start*1000).toLocaleString()+" 〜 "+new Date(point.end*1000).toLocaleString()+(point.sample_count?"":" · 保存サンプルなし"):"—");
  setText("timeline-usage",point?.sample_count?timelineMetric(point.cpu,1)+" / "+timelineMetric(point.memory,1)+" %":"—");
  setText("timeline-disk",point?.sample_count?timelineMetric(point.disk_read_speed)+" / "+timelineMetric(point.disk_write_speed):"—");
  setText("timeline-network",point?.sample_count?timelineMetric(point.network_download_speed)+" / "+timelineMetric(point.network_upload_speed):"—");
  setText("timeline-count",point?point.sample_count+" / "+bucketEvents.length:"—");
  const slider=element("timeline-slider"),play=element("timeline-play");
  if(slider){slider.max=String(Math.max(0,(timelineData?.points.length??1)-1));slider.value=String(timelineIndex);slider.disabled=!timelineData;}
  if(play)play.disabled=!timelineData;
  const filter=element("timeline-filter")?.value??"all";
  const filtered=(filter==="bucket"?bucketEvents:filter==="all"?events:events.filter(e=>e.source===filter)).slice().reverse();
  timelinePage=Math.max(0,Math.min(timelinePage,Math.max(0,Math.ceil(filtered.length/TIMELINE_PAGE)-1)));
  setText("timeline-event-count",filtered.length? (timelinePage*TIMELINE_PAGE+1)+"–"+Math.min(filtered.length,(timelinePage+1)*TIMELINE_PAGE)+" / "+filtered.length+" 件":"0 件");
  setAnalysisButton("timeline-prev",timelinePage===0);
  setAnalysisButton("timeline-next",(timelinePage+1)*TIMELINE_PAGE>=filtered.length);
  const tbody=element("timeline-event-table");
  if(tbody){
    tbody.replaceChildren();
    for(const e of filtered.slice(timelinePage*TIMELINE_PAGE,(timelinePage+1)*TIMELINE_PAGE)){
      const row=rowFor([new Date(e.wall*1000).toLocaleString(),e.source+" · "+e.label,e.pid,e.evidence]);
      if(e.created!==null)row.children[2].title="作成時刻 "+new Date(e.created*1000).toLocaleString();
      const cell=document.createElement("td"),button=document.createElement("button");
      button.type="button";button.className="recorded-button";button.textContent="時刻へ";
      button.addEventListener("click",()=>{pauseTimeline();timelineIndex=timelineBucketIndex(timelineData.points,e.wall);renderTimeline();});
      cell.appendChild(button);row.appendChild(cell);tbody.appendChild(row);
    }
  }
  timelineChart();
}

async function loadTimeline(){
  const request=++timelineRequest;
  pauseTimeline();timelineData=null;timelineIndex=0;timelinePage=0;renderTimeline();
  const seconds=Number(element("timeline-range")?.value??900);
  const endValue=element("timeline-end")?.value??"";
  const end=endValue?new Date(endValue).getTime()/1000:Date.now()/1000;
  if(!TIMELINE_RANGES.includes(seconds)||!Number.isFinite(end)||end<seconds||end>253402300799){setText("timeline-status","表示期間・時刻を確認してください");return;}
  const start=end-seconds;
  setText("timeline-status","保存履歴・ライフサイクルを取得中…");
  const query=new URLSearchParams({seconds:String(seconds),end:String(end),max_points:String(TIMELINE_POINTS)});
  const [history,tree]=await Promise.allSettled([fetchApi("/api/history/system?"+query),fetchApi("/api/process-tree")]);
  if(request!==timelineRequest)return;
  let model=null;
  if(history.status==="fulfilled"&&history.value.ok){
    try{model=timelineHistory(history.value.data,start,end);}catch(_){}
  }
  const lifecycle=tree.status==="fulfilled"&&tree.value.ok&&Array.isArray(tree.value.data?.events)?tree.value.data:null;
  const review=typeof reviewEvents==="undefined"?[]:reviewEvents;
  const growth=typeof growthTimelineEvents==="undefined"?[]:growthTimelineEvents;
  const events=timelineEvents(lifecycle,review,growth,start,end);
  timelineData={start,end,points:model?.points??timelineBuckets(start,end),events,historyAvailable:!!model,lifecycleAvailable:!!lifecycle};
  timelineIndex=timelineLastIndex(timelineData.points,events);
  const historyLabel=model?model.total+"保存サンプル · "+model.bucketSeconds+"秒区間":"保存履歴未取得";
  const treeLabel=lifecycle?"Lifecycle "+events.filter(e=>e.source==="process").length+"件（サーバーRAM）":"Lifecycle未取得";
  setText("timeline-status",historyLabel+" · "+treeLabel+" · Security/Growth "+events.filter(e=>e.source!=="process").length+"件（ブラウザRAM）");
  renderTimeline();
}

function toggleTimeline(){
  if(timelinePlayback!==null){pauseTimeline();return;}
  if(!timelineData)return;
  if(timelineIndex>=timelineData.points.length-1)timelineIndex=0;
  renderTimeline();setText("timeline-play","⏸ 一時停止");
  timelinePlayback=setInterval(()=>{
    if(!timelineData||timelineIndex>=timelineData.points.length-1){pauseTimeline();return;}
    timelineIndex++;renderTimeline();
  },400);
}

function initializeTimeline(){
  element("timeline-refresh")?.addEventListener("click",loadTimeline);
  element("timeline-range")?.addEventListener("change",resetTimeline);
  element("timeline-end")?.addEventListener("change",resetTimeline);
  element("timeline-play")?.addEventListener("click",toggleTimeline);
  element("timeline-slider")?.addEventListener("input",e=>{pauseTimeline();timelineIndex=Number(e.target.value);renderTimeline();});
  element("timeline-filter")?.addEventListener("change",()=>{timelinePage=0;renderTimeline();});
  element("timeline-prev")?.addEventListener("click",()=>{timelinePage--;renderTimeline();});
  element("timeline-next")?.addEventListener("click",()=>{timelinePage++;renderTimeline();});
  element("timeline-chart")?.addEventListener("click",e=>{
    if(!timelineData)return;
    const rect=e.currentTarget.getBoundingClientRect(),ratio=(e.clientX-rect.left-76)/(rect.width-88);
    const t=timelineData.start+Math.max(0,Math.min(0.999999,ratio))*(timelineData.end-timelineData.start);
    pauseTimeline();timelineIndex=timelineBucketIndex(timelineData.points,t);renderTimeline();
  });
  window.addEventListener("resize",timelineChart);
  window.addEventListener("imc-timeline-reset",resetTimeline);
  document.addEventListener("visibilitychange",()=>{if(document.hidden)pauseTimeline();});
  renderTimeline();
}
if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",initializeTimeline,{once:true});
else initializeTimeline();
