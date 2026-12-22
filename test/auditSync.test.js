import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { updateMarketBetHistory } from "../src/statistics/marketBetHistory.js";
import { reports, publish, recordRun } from "../src/statistics/auditSync.js";

const now="2026-01-03T12:00:00Z";
function setup(t){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"fvm-"));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  return dir;
}

test("daily and rolling ROI match local settlement, including quarter lines", t=>{
  const dir=setup(t), file=path.join(dir,"market-bets.jsonl");
  const match={id:1,utcDate:"2026-01-01T22:30:00Z",home:"A",away:"B",competition:"League"};
  const rows=[-.25,.25,0,-1,1].map(line=>({...match,category:"VALUE",
    best:{market:"AH",label:"Ф1",line,odds:2.4,probability:.6,marketFair:.4,bookmaker:"SECRET"}}));
  updateMarketBetHistory(file,rows,[],"2026-01-01T12:00:00Z");
  const local=updateMarketBetHistory(file,[],[{playedAt:match.utcDate,sourceFixtureId:1,provenance:{source:"API_FOOTBALL"},status:"FT",score:{fullTime:{home:1,away:1}}}],now);
  fs.appendFileSync(file,fs.readFileSync(file));
  const files=reports(dir,now);
  const day=files["days/2026-01-02.json"];
  assert.deepEqual(day.signals.map(s=>s.settlement),["HALF_LOSS","HALF_WIN","PUSH","LOSS","WIN"]);
  assert.equal(day.production.roi,local.roi);
  assert.ok(Math.abs(local.unitProfit-.6)<1e-8);
  assert.equal(files["latest.json"].cumulative.production.stake,5);
  for(const n of [3,7,14,30]) assert.equal(files["latest.json"].windows[n].production.roi,local.roi);
  assert.ok(!JSON.stringify(files).includes("SECRET"));
});

test("absence, successful empty scan, partial refresh and corruption",t=>{
  const dir=setup(t);
  const status=()=>reports(dir,now)["days/2026-01-03.json"].status;
  assert.equal(status(),"NOT RUN");
  recordRun(dir,now,true);
  assert.equal(status(),"NO SIGNALS");
  recordRun(dir,now,false);
  assert.equal(status(),"INCOMPLETE");
  fs.writeFileSync(path.join(dir,"market-bets.jsonl"),"{");
  assert.throws(status);
});

test("private only, retry after lost acknowledgement and no duplicate commit",async()=>{
  let visible=true, tree=[], commits=0;
  const api=async(route,body)=>{
    if(!route)return {private:!visible,default_branch:"main"};
    if(route==="/commits/main")return {sha:"head",commit:{tree:{sha:"base"}}};
    if(route.startsWith("/git/trees/"))return {tree};
    if(route==="/git/trees"){tree=body.tree.map(({path,content})=>({path,sha:blob(content)}));return {sha:"tree"};}
    if(route==="/git/commits"){commits++;return {sha:"new"};}
    if(route==="/git/refs/heads/main")throw Error("offline");
    assert.fail(route);
  };
  const files={"latest.json":{updatedAt:now}};
  await assert.rejects(publish(files,api),/NO ACCESS/);
  visible=false;
  await assert.rejects(publish(files,api),/offline/);
  await publish(files,api);
  assert.equal(commits,1);
});
import {createHash} from "node:crypto";
function blob(s){return createHash("sha1").update("blob "+Buffer.byteLength(s)+"\0"+s).digest("hex");}

test("reject a shortened local ledger before writing",async()=>{
  const api=async route=>{
    if(!route)return {private:true,default_branch:"main"};
    if(route==="/commits/main")return {sha:"head",commit:{tree:{sha:"base"}}};
    if(route.startsWith("/git/trees/"))return {tree:[{path:"latest.json",sha:"old"}]};
    if(route==="/git/blobs/old")return {content:Buffer.from(JSON.stringify({updatedAt:now,counts:{market:3}})).toString("base64")};
    assert.fail(route);
  };
  await assert.rejects(publish({"latest.json":{updatedAt:now,counts:{market:1}}},api),/INCOMPLETE/);
});

test("VOID keeps zero stake, snapshot changes and shadow counts stay separate",t=>{
  const dir=setup(t);
  const write=(name,events)=>fs.writeFileSync(path.join(dir,name+".jsonl"),events.map(JSON.stringify).join("\n"));
  const row={fixtureId:"42",kickoff:now,snapshotKey:"key",category:"NEAR",schemaVersion:2};
  write("market-bets",[{...row,type:"MARKET_BET_PREDICTION",market:"OU",odds:2},
    {type:"MARKET_BET_RESULT",snapshotKey:"key",settlement:"VOID",unitProfit:0}]);
  const snap={...row,type:"SNAPSHOT",fixtureKey:"fixture",createdAt:"2026-01-03T09:00:00Z"};
  write("predictions",[snap,{...snap,category:"VALUE",createdAt:"2026-01-03T10:00:00Z"}]);
  write("v3-shadow",[{...row,type:"V3_PREDICTION"}]);
  const day=reports(dir,now)["days/2026-01-03.json"];
  assert.equal(day.production.stake,0);
  assert.equal(day.production.roi,null);
  assert.equal(day.signals[0].unitProfit,0);
  assert.equal(day.timelines[0].firstSeen.category,"NEAR");
  assert.equal(day.timelines[0].lastPreMatch.category,"VALUE");
  assert.equal(day.shadow.predicted,1);
  assert.equal(day.baseline.predictions,0);
});

test("offline refresh survives restart and publishes later grading with the original signal",async t=>{
  const dir=setup(t);
  const file=path.join(dir,"market-bets.jsonl");
  const row={id:3,utcDate:now,home:"Alpha",away:"Beta",category:"NEAR",
    best:{market:"OU",label:"ТБ",line:2.25,odds:2,probability:.55,marketFair:.5}};
  const early="2026-01-03T09:00:00Z";
  updateMarketBetHistory(file,[row],[],early);
  recordRun(dir,early,true);
  await assert.rejects(publish(reports(dir,early),async()=>{throw Error("offline");}),/offline/);
  const later="2026-01-04T09:00:00Z";
  updateMarketBetHistory(file,[],[{playedAt:now,homeTeam:{name:"Alpha"},awayTeam:{name:"Beta"},
    score:{fullTime:{home:1,away:1}},status:"FT"}],later);
  recordRun(dir,later,true);
  const files=reports(dir,later);
  const {signals,production}=files["days/2026-01-03.json"];
  assert.equal(signals.length,1);
  assert.equal(signals[0].settlement,"HALF_LOSS");
  assert.deepEqual(signals[0].score,{home:1,away:1});
  assert.equal(production.roi,-.5);
  assert.equal(files["latest.json"].windows[3].production.roi,-.5);
});

test("audit target defaults to FVM-Audit and only permits the verified alternative",async()=>{
  const {auditTarget}=await import("../src/statistics/auditSync.js");
  assert.equal(auditTarget(),"Afoniazap/FVM-Audit");
  assert.equal(auditTarget("FVM-AuditN"),"Afoniazap/FVM-AuditN");
  assert.throws(()=>auditTarget("other/repo"),/NO ACCESS/);
});
