import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { updateMarketBetHistory, updateMarketBetMarketSnapshots, loadMarketBetStatistics } from "../src/statistics/marketBetHistory.js";
import { buildDualShadow, updateDualShadowHistory } from "../src/shadow/dualShadow.js";
import { analyseFixture } from "../src/engine/analyse.js";

function file(name){return path.join(fs.mkdtempSync(path.join(os.tmpdir(),`fvm-clv-${name}-`)),"log.jsonl");}

// --- marketBetHistory.js: CLV / market-snapshot tests -----------------------

function bet(overrides={}){
  return {id:"1",utcDate:"2026-09-10T18:00:00Z",home:"Alpha",away:"Beta",competition:"League",category:"VALUE",dataQuality:70,stability:75,
    marketFreshness:"FRESH",marketAgreement:80,
    best:{market:"1X2",label:"П1",odds:2.1,probability:.55,marketFair:.5,edge:5,ev:10,confidence:80,fds:75,bookmaker:"Book"},
    markets:[{market:"1X2",label:"П1",odds:2.1,bookmaker:"Book",benchmarkMarketOdds:{home:2.1,draw:3.2,away:4.2}}],
    ...overrides};
}
function result(home,away){return [{playedAt:"2026-09-10T18:00:00Z",homeTeam:{name:"Alpha"},awayTeam:{name:"Beta"},score:{fullTime:{home,away}},status:"FINISHED",provenance:{source:"TEST"}}];}

test("CLV correctness: price and no-vig CLV computed from real entry vs last pre-kickoff snapshot",()=>{
  const target=file("clv-basic");
  updateMarketBetHistory(target,[bet()],[],"2026-09-05T12:00:00Z");
  updateMarketBetMarketSnapshots(target,[bet()],"2026-09-05T12:00:00Z");
  // odds shorten toward the bet's own side -- positive CLV (closing worse for a new bettor than our entry)
  const moved=bet({markets:[{market:"1X2",label:"П1",odds:1.8,bookmaker:"Book",benchmarkMarketOdds:{home:1.8,draw:3.3,away:4.6}}]});
  updateMarketBetMarketSnapshots(target,[moved],"2026-09-10T17:00:00Z");
  const stats=updateMarketBetHistory(target,[],result(2,1),"2026-09-10T21:00:00Z");
  const events=fs.readFileSync(target,"utf8").trim().split("\n").map(JSON.parse);
  const clv=events.find(e=>e.type==="MARKET_BET_RESULT").clvBenchmark;
  assert.equal(clv.entry.odds,2.1);
  assert.equal(clv.closing.odds,1.8);
  assert.equal(clv.closing.lineType,"CLOSING_LINE");
  assert.ok(clv.priceClvPercent>0,"entry odds beat the closing price -> positive CLV");
  assert.ok(clv.noVigClv>0,"no-vig probability of our side rose by closing -> positive CLV");
  assert.equal(stats.categories.VALUE.clv.coverage,1);
});

test("proxy labelling: a stale last observation far from kickoff is never presented as a true closing line",()=>{
  const target=file("clv-proxy");
  updateMarketBetHistory(target,[bet()],[],"2026-09-05T12:00:00Z");
  updateMarketBetMarketSnapshots(target,[bet()],"2026-09-05T12:00:00Z");
  // no further snapshot after this -- last observation is 5 days before kickoff
  const stats=updateMarketBetHistory(target,[],result(2,1),"2026-09-10T21:00:00Z");
  const events=fs.readFileSync(target,"utf8").trim().split("\n").map(JSON.parse);
  const clv=events.find(e=>e.type==="MARKET_BET_RESULT").clvBenchmark;
  assert.equal(clv.closing.lineType,"LAST_OBSERVED_PREMATCH_PROXY");
});

test("no future-data leakage: a snapshot is never recorded at or after kickoff",()=>{
  const target=file("clv-leakage");
  updateMarketBetHistory(target,[bet()],[],"2026-09-05T12:00:00Z");
  updateMarketBetMarketSnapshots(target,[bet()],"2026-09-05T12:00:00Z");
  // kickoff itself and a time after kickoff must both be refused
  const atKickoff=updateMarketBetMarketSnapshots(target,[bet()],"2026-09-10T18:00:00Z");
  const afterKickoff=updateMarketBetMarketSnapshots(target,[bet()],"2026-09-11T00:00:00Z");
  assert.equal(atKickoff,0);
  assert.equal(afterKickoff,0);
  const events=fs.readFileSync(target,"utf8").trim().split("\n").map(JSON.parse);
  for(const snap of events.filter(e=>e.type==="MARKET_BET_MARKET_SNAPSHOT")){
    assert.ok(new Date(snap.observedAt)<new Date("2026-09-10T18:00:00Z"));
  }
});

test("no duplicates: a confirmed-unchanged price on a later fresh tick still records a new, independent observation",()=>{
  const target=file("clv-dedup");
  updateMarketBetHistory(target,[bet()],[],"2026-09-05T12:00:00Z");
  updateMarketBetMarketSnapshots(target,[bet()],"2026-09-05T12:00:00Z");
  updateMarketBetMarketSnapshots(target,[bet()],"2026-09-06T12:00:00Z");
  updateMarketBetMarketSnapshots(target,[bet()],"2026-09-07T12:00:00Z");
  const events=fs.readFileSync(target,"utf8").trim().split("\n").map(JSON.parse);
  const snapshots=events.filter(e=>e.type==="MARKET_BET_MARKET_SNAPSHOT");
  assert.equal(snapshots.length,3,"each fresh tick is its own observation, even if the price itself did not move");
  assert.deepEqual(snapshots.map(s=>s.observedAt),["2026-09-05T12:00:00Z","2026-09-06T12:00:00Z","2026-09-07T12:00:00Z"]);
});

test("no duplicates: calling the snapshot pass twice for the exact same tick never appends twice",()=>{
  const target=file("clv-dedup-exact");
  updateMarketBetHistory(target,[bet()],[],"2026-09-05T12:00:00Z");
  updateMarketBetMarketSnapshots(target,[bet()],"2026-09-05T12:00:00Z");
  updateMarketBetMarketSnapshots(target,[bet()],"2026-09-05T12:00:00Z");
  const events=fs.readFileSync(target,"utf8").trim().split("\n").map(JSON.parse);
  assert.equal(events.filter(e=>e.type==="MARKET_BET_MARKET_SNAPSHOT").length,1);
});

test("stale cached quotes are never recorded as a market snapshot",()=>{
  const target=file("clv-stale-gate");
  updateMarketBetHistory(target,[bet()],[],"2026-09-05T12:00:00Z");
  const stale=bet({marketFreshness:"STALE",markets:[{market:"1X2",label:"П1",odds:1.5,bookmaker:"Book",benchmarkMarketOdds:{home:1.5,draw:3.0,away:5.0}}]});
  const added=updateMarketBetMarketSnapshots(target,[stale],"2026-09-10T17:00:00Z");
  assert.equal(added,0);
  const events=fs.readFileSync(target,"utf8").trim().split("\n").map(JSON.parse);
  assert.equal(events.filter(e=>e.type==="MARKET_BET_MARKET_SNAPSHOT").length,0);
});

test("market comparability: a moved line is never silently compared -- stale same-line observation stays the only reference",()=>{
  const target=file("clv-lineChange");
  const ouBet=bet({best:{market:"OU",label:"ТБ 2.5",line:2.5,odds:1.9,probability:.55,marketFair:.5,edge:5,ev:10,confidence:80,fds:75,bookmaker:"Book"},
    markets:[{market:"OU",label:"ТБ 2.5",line:2.5,odds:1.9,bookmaker:"Book",benchmarkMarketOdds:{over:1.9,under:1.9}}]});
  updateMarketBetHistory(target,[ouBet],[],"2026-09-05T12:00:00Z");
  updateMarketBetMarketSnapshots(target,[ouBet],"2026-09-05T12:00:00Z");
  // line moves to 3.0 -- "ТБ 2.5" candidate no longer exists this tick
  const movedLine=bet({best:{market:"OU",label:"ТБ 2.5",line:2.5,odds:1.9,probability:.55,marketFair:.5,edge:5,ev:10,confidence:80,fds:75,bookmaker:"Book"},
    markets:[{market:"OU",label:"ТБ 3.0",line:3,odds:1.95,bookmaker:"Book",benchmarkMarketOdds:{over:1.95,under:1.85}}]});
  updateMarketBetMarketSnapshots(target,[movedLine],"2026-09-08T12:00:00Z");
  const events=fs.readFileSync(target,"utf8").trim().split("\n").map(JSON.parse);
  assert.equal(events.filter(e=>e.type==="MARKET_BET_MARKET_SNAPSHOT").length,1,"the line-3.0 tick must not be recorded as a same-line observation for a line-2.5 bet");
  const stats=updateMarketBetHistory(target,[],[{playedAt:"2026-09-10T18:00:00Z",homeTeam:{name:"Alpha"},awayTeam:{name:"Beta"},score:{fullTime:{home:2,away:1}},status:"FINISHED",provenance:{source:"TEST"}}],"2026-09-10T21:00:00Z");
  assert.equal(stats.categories.VALUE.clv.coverage,1);
});

test("missing-data handling: no reachable quote at all stores null CLV with an explicit reason",()=>{
  const target=file("clv-missing");
  const ouBet=bet({best:{market:"OU",label:"ТБ 2.5",line:2.5,odds:1.9,probability:.55,marketFair:.5,edge:5,ev:10,confidence:80,fds:75,bookmaker:"Book"},markets:[]});
  updateMarketBetHistory(target,[ouBet],[],"2026-09-05T12:00:00Z");
  // never matches a candidate -- market stopped being quoted entirely
  updateMarketBetMarketSnapshots(target,[ouBet],"2026-09-08T12:00:00Z");
  const stats=updateMarketBetHistory(target,[],[{playedAt:"2026-09-10T18:00:00Z",homeTeam:{name:"Alpha"},awayTeam:{name:"Beta"},score:{fullTime:{home:2,away:1}},status:"FINISHED",provenance:{source:"TEST"}}],"2026-09-10T21:00:00Z");
  const events=fs.readFileSync(target,"utf8").trim().split("\n").map(JSON.parse);
  const clv=events.find(e=>e.type==="MARKET_BET_RESULT").clvBenchmark;
  assert.equal(clv.priceClvPercent,null);
  assert.equal(clv.noVigClv,null);
  assert.equal(clv.reason,"NO_PREMATCH_SNAPSHOT_AVAILABLE");
  assert.equal(stats.categories.VALUE.clv.unavailableReasons.NO_PREMATCH_SNAPSHOT_AVAILABLE,1);
});

test("compatibility with existing logs: legacy events without CLV/market-coverage fields still aggregate without crashing",()=>{
  const target=file("clv-legacy");
  fs.mkdirSync(path.dirname(target),{recursive:true});
  const legacyPrediction={schemaVersion:2,type:"MARKET_BET_PREDICTION",recordType:"PREDICTION",snapshotKey:"legacy-1",fixtureId:"99",createdAt:"2026-08-01T10:00:00Z",kickoff:"2026-08-01T18:00:00Z",home:"Old A",away:"Old B",competition:"League",category:"VALUE",market:"1X2",selection:"П1",line:null,odds:2,bookmaker:"Book",modelProbability:.55,fairMarketProbability:.5,edge:5,ev:10,confidence:80,dataQuality:70,stability:75,fds:75,stakePercent:null};
  const legacyResult={schemaVersion:2,type:"MARKET_BET_RESULT",recordType:"RESULT",snapshotKey:"legacy-1",fixtureId:"99",gradedAt:"2026-08-01T21:00:00Z",settlement:"WIN",unitStake:1,unitProfit:1,score:{home:1,away:0},resultSource:"TEST"};
  fs.writeFileSync(target,[legacyPrediction,legacyResult].map(JSON.stringify).join("\n")+"\n");
  const stats=loadMarketBetStatistics(target);
  assert.equal(stats.predictions,1);
  assert.equal(stats.completed,1);
  assert.equal(stats.clv.coverage,0,"legacy rows without clvBenchmark never fabricate a positive CLV coverage count");
  assert.equal(stats.clv.sample,1);
});

// --- shadow/dualShadow.js: CLV tests -----------------------------------------

const config={minDataQuality:70,minEdge:4,minEv:5,minConfidence:70,minStability:70};
const fixture={id:"provider-1",homeId:1,awayId:2,home:"Alpha FC",away:"Beta FC",competition:"League",competitionCode:"L1",utcDate:"2026-09-10T18:00:00Z"};
function shadowContext(){
  const total=[
    {team:{id:1,name:"Alpha FC"},playedGames:12,points:24,goalsFor:22,goalsAgainst:12,goalDifference:10},
    {team:{id:2,name:"Beta FC"},playedGames:12,points:17,goalsFor:15,goalsAgainst:15,goalDifference:0}
  ];
  const finished=[];
  for(let i=0;i<5;i++){
    finished.push({id:`h${i}`,utcDate:`2026-08-0${i+1}T12:00:00Z`,homeTeam:{id:1,name:"Alpha FC"},awayTeam:{id:10+i,name:`H${i}`},score:{fullTime:{home:2,away:1}}});
    finished.push({id:`a${i}`,utcDate:`2026-08-0${i+1}T15:00:00Z`,homeTeam:{id:20+i,name:`A${i}`},awayTeam:{id:2,name:"Beta FC"},score:{fullTime:{home:1,away:1}}});
  }
  return {standings:{standings:[{type:"TOTAL",table:total},{type:"HOME",table:total},{type:"AWAY",table:total}]},finished,scheduled:[]};
}
function shadowOdds(h,d,a){
  return {agreement:70,bookmakers:[{name:"Book",h2h:{home:h,draw:d,away:a}}],best:{h2h:{home:{odds:h,bookmaker:"Book"},draw:{odds:d,bookmaker:"Book"},away:{odds:a,bookmaker:"Book"}},totals:{},spreads:{}}};
}
function shadowHistory(score){return [{sourceFixtureId:fixture.id,playedAt:fixture.utcDate,homeTeam:{name:"Alpha FC"},awayTeam:{name:"Beta FC"},score:{fullTime:score},provenance:{source:"FOOTBALL_DATA"}}];}

test("dual shadow CLV: entry/closing captured with time, source, market, selection and odds",()=>{
  const target=file("shadow-clv");
  let production=analyseFixture(fixture,shadowContext(),shadowOdds(2.1,3.2,4.2),config);
  let row={...production,shadow:buildDualShadow(fixture,shadowContext(),production.consensusProbability)};
  updateDualShadowHistory(target,[row],[],"2026-09-05T12:00:00Z");
  production=analyseFixture(fixture,shadowContext(),shadowOdds(1.8,3.3,4.6),config);
  row={...production,shadow:buildDualShadow(fixture,shadowContext(),production.consensusProbability)};
  updateDualShadowHistory(target,[row],[],"2026-09-10T17:00:00Z");
  updateDualShadowHistory(target,[],shadowHistory({home:2,away:1}),"2026-09-10T21:00:00Z");
  const events=fs.readFileSync(target,"utf8").trim().split("\n").map(JSON.parse);
  const clv=events.find(e=>e.type==="SHADOW_RESULT").clvBenchmark;
  assert.equal(clv.market,"1X2");
  assert.equal(clv.selection,"home");
  assert.equal(clv.entry.odds,2.1);
  assert.equal(clv.closing.odds,1.8);
  assert.ok(Number.isFinite(clv.priceClvPercent));
  assert.ok(Number.isFinite(clv.noVigClv));
  assert.equal(clv.reason,null);
});

test("dual shadow CLV: single observation never fabricates a movement-based no-vig CLV",()=>{
  const target=file("shadow-clv-single");
  const production=analyseFixture(fixture,shadowContext(),shadowOdds(2.1,3.2,4.2),config);
  const row={...production,shadow:buildDualShadow(fixture,shadowContext(),production.consensusProbability)};
  updateDualShadowHistory(target,[row],[],"2026-09-05T12:00:00Z");
  updateDualShadowHistory(target,[],shadowHistory({home:2,away:1}),"2026-09-10T21:00:00Z");
  const events=fs.readFileSync(target,"utf8").trim().split("\n").map(JSON.parse);
  const clv=events.find(e=>e.type==="SHADOW_RESULT").clvBenchmark;
  assert.equal(clv.noVigClv,null);
  assert.match(clv.reason,/SINGLE_OBSERVATION_NO_MOVEMENT_DATA/);
});

test("dual shadow CLV: no leakage -- benchmark series never includes an observation at/after kickoff",()=>{
  const target=file("shadow-clv-leakage");
  const production=analyseFixture(fixture,shadowContext(),shadowOdds(2.1,3.2,4.2),config);
  const row={...production,shadow:buildDualShadow(fixture,shadowContext(),production.consensusProbability)};
  updateDualShadowHistory(target,[row],[],"2026-09-05T12:00:00Z");
  // at kickoff and after kickoff must both be refused by the existing guard
  updateDualShadowHistory(target,[row],[],"2026-09-10T18:00:00Z");
  updateDualShadowHistory(target,[row],[],"2026-09-10T19:00:00Z");
  const events=fs.readFileSync(target,"utf8").trim().split("\n").map(JSON.parse);
  for(const b of events.filter(e=>e.type==="SHADOW_MARKET_BENCHMARK")){
    assert.ok(new Date(b.observedAt)<new Date(fixture.utcDate));
  }
});

// --- bookmaker comparability: entry vs closing from different books --------

test("marketBetHistory CLV: a closing price from a different bookmaker than the entry is flagged, not silently mixed",()=>{
  const target=file("clv-crossbook-mb");
  updateMarketBetHistory(target,[bet()],[],"2026-09-05T12:00:00Z");
  updateMarketBetMarketSnapshots(target,[bet()],"2026-09-05T12:00:00Z");
  const otherBook=bet({markets:[{market:"1X2",label:"П1",odds:1.8,bookmaker:"OtherBook",benchmarkMarketOdds:{home:1.8,draw:3.3,away:4.6}}]});
  updateMarketBetMarketSnapshots(target,[otherBook],"2026-09-10T17:00:00Z");
  updateMarketBetHistory(target,[],result(2,1),"2026-09-10T21:00:00Z");
  const events=fs.readFileSync(target,"utf8").trim().split("\n").map(JSON.parse);
  const clv=events.find(e=>e.type==="MARKET_BET_RESULT").clvBenchmark;
  assert.equal(clv.entry.bookmaker,"Book");
  assert.equal(clv.closing.bookmaker,"OtherBook");
  assert.equal(clv.crossBookmaker,true);
});

test("marketBetHistory CLV: same bookmaker at entry and closing is not flagged as cross-bookmaker",()=>{
  const target=file("clv-samebook-mb");
  updateMarketBetHistory(target,[bet()],[],"2026-09-05T12:00:00Z");
  updateMarketBetMarketSnapshots(target,[bet()],"2026-09-05T12:00:00Z");
  const moved=bet({markets:[{market:"1X2",label:"П1",odds:1.8,bookmaker:"Book",benchmarkMarketOdds:{home:1.8,draw:3.3,away:4.6}}]});
  updateMarketBetMarketSnapshots(target,[moved],"2026-09-10T17:00:00Z");
  const stats=updateMarketBetHistory(target,[],result(2,1),"2026-09-10T21:00:00Z");
  const events=fs.readFileSync(target,"utf8").trim().split("\n").map(JSON.parse);
  const clv=events.find(e=>e.type==="MARKET_BET_RESULT").clvBenchmark;
  assert.equal(clv.crossBookmaker,false);
  assert.equal(stats.categories.VALUE.clv.crossBookmakerCount,0);
});

test("dual shadow CLV: a closing price from a different bookmaker than the entry is flagged",()=>{
  const target=file("shadow-clv-crossbook");
  let production=analyseFixture(fixture,shadowContext(),shadowOdds(2.1,3.2,4.2),config);
  let row={...production,shadow:buildDualShadow(fixture,shadowContext(),production.consensusProbability)};
  updateDualShadowHistory(target,[row],[],"2026-09-05T12:00:00Z");
  production=analyseFixture(fixture,shadowContext(),{agreement:70,bookmakers:[{name:"OtherBook",h2h:{home:1.8,draw:3.3,away:4.6}}],best:{h2h:{home:{odds:1.8,bookmaker:"OtherBook"},draw:{odds:3.3,bookmaker:"OtherBook"},away:{odds:4.6,bookmaker:"OtherBook"}},totals:{},spreads:{}}},config);
  row={...production,shadow:buildDualShadow(fixture,shadowContext(),production.consensusProbability)};
  updateDualShadowHistory(target,[row],[],"2026-09-10T17:00:00Z");
  updateDualShadowHistory(target,[],shadowHistory({home:2,away:1}),"2026-09-10T21:00:00Z");
  const events=fs.readFileSync(target,"utf8").trim().split("\n").map(JSON.parse);
  const clv=events.find(e=>e.type==="SHADOW_RESULT").clvBenchmark;
  assert.equal(clv.entry.bookmaker,"Book");
  assert.equal(clv.closing.bookmaker,"OtherBook");
  assert.equal(clv.crossBookmaker,true);
});

test("dual shadow CLV: a legacy prediction with no recorded selection never guesses the side",()=>{
  const target=file("shadow-clv-legacy-selection");
  let production=analyseFixture(fixture,shadowContext(),shadowOdds(2.1,3.2,4.2),config);
  let row={...production,shadow:buildDualShadow(fixture,shadowContext(),production.consensusProbability)};
  updateDualShadowHistory(target,[row],[],"2026-09-05T12:00:00Z");
  production=analyseFixture(fixture,shadowContext(),shadowOdds(1.8,3.3,4.6),config);
  row={...production,shadow:buildDualShadow(fixture,shadowContext(),production.consensusProbability)};
  updateDualShadowHistory(target,[row],[],"2026-09-10T17:00:00Z");
  // Simulate a pre-fix legacy SHADOW_PREDICTION (written before
  // marketBenchmark.selection read the correct field) by stripping it out
  // after the fact, the same shape every real pre-fix record has.
  const lines=fs.readFileSync(target,"utf8").trim().split("\n").map(JSON.parse);
  const rewritten=lines.map(line=>{
    if(line.type==="SHADOW_PREDICTION"&&line.marketBenchmark)delete line.marketBenchmark.selection;
    return line;
  });
  fs.writeFileSync(target,rewritten.map(l=>JSON.stringify(l)).join("\n")+"\n");
  updateDualShadowHistory(target,[],shadowHistory({home:2,away:1}),"2026-09-10T21:00:00Z");
  const events=fs.readFileSync(target,"utf8").trim().split("\n").map(JSON.parse);
  const clv=events.find(e=>e.type==="SHADOW_RESULT").clvBenchmark;
  assert.equal(clv.selection,null);
  assert.equal(clv.priceClvPercent,null);
  assert.equal(clv.noVigClv,null);
  assert.equal(clv.reason,"SELECTION_UNKNOWN_LEGACY_RECORD");
});

test("dual shadow CLV: a confirmed-unchanged fresh price near kickoff is a real closing line, not a stale proxy",()=>{
  const target=file("shadow-clv-unchanged-fresh");
  let production=analyseFixture(fixture,shadowContext(),shadowOdds(2.1,3.2,4.2),config);
  let row={...production,shadow:buildDualShadow(fixture,shadowContext(),production.consensusProbability)};
  updateDualShadowHistory(target,[row],[],"2026-09-05T12:00:00Z");
  // identical odds on every subsequent tick -- the price genuinely never moved
  production=analyseFixture(fixture,shadowContext(),shadowOdds(2.1,3.2,4.2),config);
  row={...production,shadow:buildDualShadow(fixture,shadowContext(),production.consensusProbability)};
  updateDualShadowHistory(target,[row],[],"2026-09-10T17:30:00Z");
  updateDualShadowHistory(target,[],shadowHistory({home:2,away:1}),"2026-09-10T21:00:00Z");
  const events=fs.readFileSync(target,"utf8").trim().split("\n").map(JSON.parse);
  const benchmarks=events.filter(e=>e.type==="SHADOW_MARKET_BENCHMARK");
  assert.equal(benchmarks.length,2,"a confirmed-unchanged fresh tick is still its own observation");
  const clv=events.find(e=>e.type==="SHADOW_RESULT").clvBenchmark;
  assert.equal(clv.closing.observedAt,"2026-09-10T17:30:00Z");
  assert.equal(clv.closing.lineType,"CLOSING_LINE","30min before kickoff with a confirmed-fresh tick must not be misclassified as a distant proxy");
});

test("dual shadow CLV: entry no-vig unavailable when market was STALE at prediction time and only turned fresh much later",()=>{
  const target=file("shadow-clv-stale-entry");
  let production=analyseFixture(fixture,shadowContext(),shadowOdds(2.1,3.2,4.2),config);
  let row={...production,shadow:buildDualShadow(fixture,shadowContext(),production.consensusProbability),marketFreshness:"STALE"};
  updateDualShadowHistory(target,[row],[],"2026-09-05T12:00:00Z");
  // market only becomes FRESH two days later -- the first available benchmark
  // is far later than the real entry (prediction.createdAt)
  production=analyseFixture(fixture,shadowContext(),shadowOdds(1.9,3.3,4.4),config);
  row={...production,shadow:buildDualShadow(fixture,shadowContext(),production.consensusProbability)};
  updateDualShadowHistory(target,[row],[],"2026-09-07T12:00:00Z");
  production=analyseFixture(fixture,shadowContext(),shadowOdds(1.8,3.3,4.6),config);
  row={...production,shadow:buildDualShadow(fixture,shadowContext(),production.consensusProbability)};
  updateDualShadowHistory(target,[row],[],"2026-09-10T17:00:00Z");
  updateDualShadowHistory(target,[],shadowHistory({home:2,away:1}),"2026-09-10T21:00:00Z");
  const events=fs.readFileSync(target,"utf8").trim().split("\n").map(JSON.parse);
  // the prediction itself was still recorded (odds were available even though
  // the broader market snapshot was STALE that tick)
  assert.equal(events.filter(e=>e.type==="SHADOW_PREDICTION").length,1);
  assert.equal(events.filter(e=>e.type==="SHADOW_MARKET_BENCHMARK").length,2);
  const clv=events.find(e=>e.type==="SHADOW_RESULT").clvBenchmark;
  assert.equal(clv.noVigClv,null,"the first available benchmark is 2 days after the real entry -- must not be used as the entry no-vig reference");
  assert.match(clv.reason,/NO_PREMATCH_BENCHMARK_AT_ENTRY/);
  assert.ok(Number.isFinite(clv.priceClvPercent),"price CLV still uses the real recorded entry odds and is unaffected");
});
