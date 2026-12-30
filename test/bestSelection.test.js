import test from "node:test";
import assert from "node:assert/strict";
import { analyseFixture } from "../src/engine/analyse.js";
import { extractMarkets } from "../src/connectors/odds.js";

const F={id:"f1",home:"Alpha",away:"Beta",homeId:1,awayId:2,utcDate:"2026-08-26T18:00:00Z"};
const table=[1,2].map((id,i)=>({team:{id},position:i+1,playedGames:20,goalsFor:30,goalsAgainst:28,points:28}));
const finished=Array.from({length:120},(_,i)=>({utcDate:new Date(Date.parse(F.utcDate)-(i+4)*864e5).toISOString(),homeTeam:{id:i%2?1:50},awayTeam:{id:i%2?60:2},score:{fullTime:{home:1,away:1}}}));
const context={standings:{standings:["TOTAL","HOME","AWAY"].map(type=>({type,table}))},finished};
const squad={injuriesAvailable:true,lineupsAvailable:true,confirmedLineups:true};
const CONFIG={minEdge:3.5,minEv:5,minConfidence:70,minDataQuality:70,minStability:70};
function run([over,under],config=CONFIG){
  const event={home_team:"Alpha",away_team:"Beta",bookmakers:["A","B","C","D","E","F"].map(title=>({title,markets:[
    {key:"h2h",outcomes:[{name:"Alpha",price:2.1},{name:"Draw",price:3.4},{name:"Beta",price:3.45}]},
    {key:"totals",outcomes:[{name:"Over",point:2.5,price:over},{name:"Under",point:2.5,price:under}]}]}))};
  return analyseFixture(F,context,extractMarkets(event),config,squad);
}

test("a gate-failing total no longer hides a 1X2 candidate that passes every VALUE gate",()=>{
  for(const totals of [[1.95,1.87],[2.3,1.62],[2.6,1.5],[2.9,1.42]]){
    const result=run(totals);
    assert.equal(result.category,"VALUE",totals.join("/"));
    assert.equal(result.best.label,"П2",totals.join("/"));
  }
});

test("with no passing candidate the choice stays the highest FDS and is never VALUE",()=>{
  for(const strict of [{minEdge:30},{minEv:500},{minConfidence:95},{minDataQuality:100},{minStability:100}]){
    const result=run([2.6,1.5],{...CONFIG,...strict});
    assert.notEqual(result.category,"VALUE",JSON.stringify(strict));
    assert.equal(result.best,result.markets[0],JSON.stringify(strict));
  }
});

test("among several passing candidates the highest FDS wins",()=>{
  const result=run([2.6,1.5],{...CONFIG,minConfidence:40});
  assert.equal(result.category,"VALUE");
  assert.equal(result.best,result.markets[0]);
});

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { updateMarketBetHistory } from "../src/statistics/marketBetHistory.js";
import { updatePredictionSnapshots } from "../src/statistics/predictionHistory.js";
import { reports } from "../src/statistics/auditSync.js";

test("tag only VALUE picks that displaced the previous eligible FDS leader",()=>{
  assert.equal(run([1.95,1.87]).valueOrigin,"FDS_FIRST");
  assert.equal(run([2.3,1.62]).valueOrigin,"GATES_ONLY");
  assert.equal(run([2.6,1.5],{...CONFIG,minConfidence:95}).valueOrigin,null);
});

test("audit preserves first bet origin across refreshes, excludes capped NEAR and separates legacy VALUE",t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"fvm-origin-"));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file=path.join(dir,"market-bets.jsonl"), now="2026-08-26T12:00:00Z";
  const added=run([2.3,1.62]), old=run([1.95,1.87]);
  const rows=[added,{...added,category:"NEAR"},{...old,id:"2",home:"Gamma"},
    {...old,id:"3",home:"Delta",valueOrigin:undefined}];
  updateMarketBetHistory(file,rows,[],now);
  updatePredictionSnapshots(path.join(dir,"predictions.jsonl"),[added],now);
  updateMarketBetHistory(file,[old],[],now);
  const end="2026-08-26T22:00:00Z";
  updateMarketBetHistory(file,[],[{playedAt:F.utcDate,sourceFixtureId:F.id,provenance:{source:"API_FOOTBALL"},
    status:"FT",score:{fullTime:{home:0,away:1}}}],end);
  const files=reports(dir,end), day=files["days/2026-08-26.json"];
  assert.deepEqual(day.signals.map(s=>s.valueOrigin),["GATES_ONLY",null,"FDS_FIRST",null]);
  assert.equal(day.timelines[0].firstSeen.valueOrigin,"GATES_ONLY");
  const groups=day.production.byValueOrigin;
  assert.equal(groups.GATES_ONLY.roi,added.best.odds-1);
  assert.equal(groups.FDS_FIRST.predictions,1);
  assert.equal(groups.UNKNOWN.predictions,1);
  assert.deepEqual(files["latest.json"].cumulative.production.byValueOrigin,groups);
});
