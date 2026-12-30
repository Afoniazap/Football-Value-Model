import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { buildMarketBetStatistics } from "./marketBetHistory.js";
import { buildFixtureTimelines, buildPredictionStatistics } from "./predictionHistory.js";
import { buildDualShadowStatistics } from "../shadow/dualShadow.js";
import { buildV3ShadowStatistics } from "../shadow/v3History.js";

const kyiv=new Intl.DateTimeFormat("sv-SE",{timeZone:"Europe/Kyiv"});
const dateOf=iso=>kyiv.format(new Date(iso));
const pick=(row,fields)=>row && Object.fromEntries(fields.split(" ").map(k=>[k,
  ["number","string","boolean"].includes(typeof row[k])?row[k]:null]));
const snapshot=row=>pick(row,"fixtureId kickoff competition createdAt category valueOrigin market selection line odds modelProbability edge ev fds");

export function recordRun(dir,at,complete){
  fs.mkdirSync(dir,{recursive:true});
  fs.appendFileSync(path.join(dir,"audit-runs.jsonl"),JSON.stringify({at,complete})+"\n");
}

function read(dir,name){
  try{
    return fs.readFileSync(path.join(dir,name+".jsonl"),"utf8").split(/\r?\n/).filter(Boolean).map(JSON.parse);
  }catch(e){
    if(e.code==="ENOENT")return [];
    throw e;
  }
}

// Assign results to the original kickoff day, even when graded days later.
function partition(events){
  const days=new Map(), keys=new Map(), fixtures=new Map();
  for(const row of events){
    if(!row.kickoff)continue;
    const day=dateOf(row.kickoff);
    keys.set(row.snapshotKey,day);
    fixtures.set(row.fixtureId,day);
  }
  for(const row of events){
    const day=row.kickoff?dateOf(row.kickoff):row.snapshotKey?keys.get(row.snapshotKey):fixtures.get(row.fixtureId);
    if(!day)continue;
    if(!days.has(day))days.set(day,[]);
    days.get(day).push(row);
  }
  return days;
}

function summarize({market,predictions,dual,v3}){
  const shadow=buildDualShadowStatistics(dual);
  const third=buildV3ShadowStatistics(v3);
  const baseline=buildPredictionStatistics(predictions);
  return {
    // buildMarketBetStatistics already separates VALUE/NEAR (.categories) and
    // now carries a .clv aggregate (overall + per category) alongside it.
    production:buildMarketBetStatistics(market),
    baseline:pick(baseline,"predictions completed pending accuracy brier logLoss"),
    shadow:{
      challenger:shadow.challenger,v2h:shadow.v2h,
      clv:shadow.clv,
      clvByCategory:Object.fromEntries(["VALUE","NEAR"].map(cat=>[cat,shadow.byProductionCategory?.[cat]?.clv??null])),
      ...pick(third,"predicted skipped failed pending completed"),
      v3:third.v3,independentPoisson:third.independentPoisson
    }
  };
}

function signals(events){
  const unique=new Map(), results=new Map();
  for(const row of events){
    if(row.type==="MARKET_BET_PREDICTION"&&row.schemaVersion===2)unique.set(row.snapshotKey,row);
    if(row.type==="MARKET_BET_RESULT")results.set(row.snapshotKey,row);
  }
  return Array.from(unique,([key,row])=>{
    const result=results.get(key);
    const clv=result?.clvBenchmark;
    return {...snapshot(row),score:pick(result?.score,"home away")??null,
      gradedAt:result?.gradedAt??null,settlement:result?.settlement??null,unitProfit:result?.unitProfit??null,
      clv:clv?{priceClvPercent:clv.priceClvPercent,noVigClv:clv.noVigClv,lineType:clv.closing?.lineType??null,reason:clv.reason??null}:null};
  });
}

export function reports(dir,now){
  const history=read(dir,"audit-runs");
  const runs=new Map(history.map(run=>[dateOf(run.at),run]));
  const sources={market:read(dir,"market-bets"),predictions:read(dir,"predictions"),
    dual:read(dir,"dual-shadow"),v3:read(dir,"v3-shadow")};
  const groups=Object.entries(sources).map(([name,events])=>[name,partition(events)]);
  const select=dates=>Object.fromEntries(groups.map(([name,map])=>[name,dates.flatMap(d=>map.get(d)||[])]));
  const today=dateOf(now);
  const recent=Array.from({length:30},(_,i)=>new Date(Date.parse(today)-i*86400000).toISOString().slice(0,10));
  const dates=new Set([...recent,...runs.keys(),...groups.flatMap(([,map])=>[...map.keys()])]);
  const files={}, days={};
  for(const date of [...dates].sort()){
    const events=select([date]), rows=signals(events.market), run=runs.get(date);
    const timelines=buildFixtureTimelines(events.predictions).map(t=>({
      firstSeen:snapshot(t.first),lastPreMatch:snapshot(t.lastPreMatch),
      settlement:t.result?.settlement??null,score:pick(t.result?.finalScore,"home away")??null
    }));
    const status=run?.complete===false||rows.some(r=>!r.settlement&&date<today)?"INCOMPLETE":
      rows.length?"OK":run?.complete?"NO SIGNALS":timelines.length?"INCOMPLETE":"NOT RUN";
    const stats=summarize(events);
    days[date]={status,count:rows.length,roi:stats.production.roi};
    files["days/"+date+".json"]={date,status,lastRun:run?.at??null,...stats,signals:rows,timelines};
  }
  const windows=Object.fromEntries([3,7,14,30].map(n=>{
    const range=recent.slice(0,n);
    return [n,{from:range.at(-1),to:today,...summarize(select(range))}];
  }));
  const counts=Object.fromEntries(Object.entries(sources).map(([name,rows])=>[name,rows.length]));
  counts.runs=history.length;
  files["latest.json"]={schemaVersion:1,counts,updatedAt:now,timeZone:"Europe/Kyiv",days,windows,cumulative:summarize(sources)};
  return files;
}

function blobId(content){
  return createHash("sha1").update("blob "+Buffer.byteLength(content)+"\0"+content).digest("hex");
}

// One fast-forward for all changed days and the index. A lost reply is safe.
export async function publish(files,api){
  const repo=await api("");
  if(repo.private!==true)throw Error("NO ACCESS");
  const branch=encodeURIComponent(repo.default_branch);
  const head=await api("/commits/"+branch);
  const base_tree=head.commit.tree.sha;
  const remote=await api("/git/trees/"+base_tree+"?recursive=1");
  if(remote.truncated)throw Error("INCOMPLETE");
  const hashes=new Map(remote.tree.map(row=>[row.path,row.sha]));
  const tree=[];
  for(const [path,data] of Object.entries(files)){
    const content=JSON.stringify(data,null,2)+"\n";
    if(process.env.FVM_AUDIT_TOKEN&&content.includes(process.env.FVM_AUDIT_TOKEN))throw Error("INCOMPLETE");
    if(hashes.get(path)!==blobId(content))tree.push({path,mode:"100644",type:"blob",content});
  }
  if(!tree.length)return;
  if(hashes.has("latest.json")){
    const blob=await api("/git/blobs/"+hashes.get("latest.json"));
    const previous=JSON.parse(Buffer.from(blob.content,"base64").toString());
    const current=files["latest.json"];
    if(previous.updatedAt>current.updatedAt||!previous.counts||
        Object.entries(previous.counts).some(([name,n])=>!(current.counts[name]>=n))){
      throw Error("INCOMPLETE");
    }
  }
  const next=await api("/git/trees",{base_tree,tree});
  const identity={name:"FVM",email:"fvm@users.noreply.github.com"};
  const commit=await api("/git/commits",{message:"Update FVM audit",parents:[head.sha],
    tree:next.sha,author:identity,committer:identity});
  await api("/git/refs/heads/"+branch,{sha:commit.sha,force:false},"PATCH");
}

export function auditTarget(name="FVM-Audit"){
  if(!["FVM-Audit","FVM-AuditN"].includes(name))throw Error("NO ACCESS");
  return "Afoniazap/"+name;
}

async function github(route,body,method=body?"POST":"GET"){
  const response=await fetch("https://api.github.com/repos/"+auditTarget(process.env.FVM_AUDIT_REPO)+route,{
    method,redirect:"error",signal:AbortSignal.timeout(20000),
    headers:{Authorization:"Bearer "+process.env.FVM_AUDIT_TOKEN,"Content-Type":"application/json"},
    body:JSON.stringify(body)
  });
  if(!response.ok)throw Error([401,403,404].includes(response.status)?"NO ACCESS":"RETRY");
  return response.json();
}

export async function sync(dir){
  try{
    const now=read(dir,"audit-runs").at(-1)?.at;
    if(!now)throw Error("INCOMPLETE");
    const files=reports(dir,now);
    if(!process.env.FVM_AUDIT_TOKEN)throw Error("NO ACCESS");
    await publish(files,github);
    return "OK";
  }catch(e){
    return e.message==="NO ACCESS"?"NO ACCESS":e instanceof SyntaxError||e.message==="INCOMPLETE"?"INCOMPLETE":"RETRY";
  }
}

// The append-only ledgers are the durable queue. Coalesce refreshes during I/O.
let running=false, dirty=false;
export function afterRefresh(dir,complete){
  try{
    recordRun(dir,new Date().toISOString(),complete);
  }catch{
    console.warn("FVM audit: INCOMPLETE");
    return;
  }
  if(!process.env.FVM_AUDIT_TOKEN)return;
  dirty=true;
  if(running)return;
  running=true;
  setImmediate(async()=>{
    try{
      while(dirty){
        dirty=false;
        console.log("FVM audit:",await sync(dir));
      }
    }finally{running=false;}
  });
}
