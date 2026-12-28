import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getOddsApiIoMarkets } from "../src/connectors/oddsApiIo.js";
import * as odds from "../src/connectors/odds.js";
import { analyseFixture } from "../src/engine/analyse.js";
import { configureApiFootball, getApiFootballCompetitionContext, getFinishedFixturesForDate } from "../src/connectors/apiFootball.js";
import { configureFootballData, getCompetitionContext } from "../src/connectors/footballData.js";
import { extractFinishedMatches } from "../src/history/cacheBackfill.js";
import { normalizeHistoryMatch } from "../src/history/localHistory.js";
import { updatePredictionHistory, updatePredictionSnapshots } from "../src/statistics/predictionHistory.js";
import { updateMarketBetHistory } from "../src/statistics/marketBetHistory.js";

const tmp=()=>fs.mkdtempSync(path.join(os.tmpdir(),"fvm-integrity-"));
const ok=data=>({ok:true,status:200,headers:{get:()=>null},json:async()=>data});
const readJsonl=file=>fs.readFileSync(file,"utf8").trim().split("\n").map(line=>JSON.parse(line));
const FIXTURE={id:"f1",competitionCode:"BSA",home:"Alpha",away:"Beta",homeId:1,awayId:2,utcDate:"2026-08-26T18:00:00Z"};

async function marketsFor(markets){
  const request=async url=>ok(url.pathname.endsWith("/events")
    ?[{id:11,home:"Alpha",away:"Beta",date:FIXTURE.utcDate}]
    :[{eventId:11,bookmakers:{book:markets}}]);
  const result=await getOddsApiIoMarkets({apiKey:"k",fixtures:[FIXTURE],cacheDir:tmp(),request});
  return {result,market:odds.extractMarkets(result.byFixtureId.f1)};
}

test("odds-api.io: corners/half-time/team/card markets never become full-time goal lines",async()=>{
  const {result,market}=await marketsFor([
    {name:"Corners Totals",odds:[{hdp:9.5,over:1.9,under:1.9}]},
    {name:"Totals HT",odds:[{hdp:2.5,over:6.5,under:1.1}]},
    {name:"Team Total Home",odds:[{hdp:2.5,over:5.5,under:1.12}]},
    {name:"Bookings Totals",odds:[{hdp:4.5,over:1.9,under:1.9}]},
    {name:"Spread HT",odds:[{hdp:-1.5,home:7,away:1.08}]},
    {name:"Corners Spread",odds:[{hdp:-1.5,home:1.8,away:2}]},
    {name:"European Handicap",odds:[{hdp:-1,home:3.4,draw:3.6,away:1.9}]},
    {name:"ML",odds:[{home:1.9,draw:3.5,away:4.2}]},
    {name:"Totals",odds:[{hdp:2.5,over:1.91,under:1.99}]},
    {name:"Spread",odds:[{hdp:-1.5,home:3.1,away:1.38}]}
  ]);
  assert.deepEqual(Object.keys(market.best.totals).sort(),["Over|2.5","Under|2.5"]);
  assert.equal(market.best.totals["Over|2.5"].odds,1.91);
  assert.deepEqual(Object.keys(market.best.spreads).sort(),["Alpha|-1.5","Beta|1.5"]);
  assert.equal(market.best.spreads["Alpha|-1.5"].odds,3.1);
  assert.equal(market.best.h2h.home.odds,1.9);
  assert.ok(result.perFixture.f1.ignoredMarkets.includes("Corners Totals"),"dropped names must be visible in diagnostics");
});

test("odds-api.io: a 3-way handicap row is not an Asian handicap",async()=>{
  const {market}=await marketsFor([{name:"ML",odds:[{home:1.9,draw:3.5,away:4.2}]},{name:"Handicap",odds:[{hdp:-1,home:3.4,draw:3.6,away:1.9}]}]);
  assert.deepEqual(market.best.spreads,{});
});

test("odds-api.io: accepted full-time name variants keep working",async()=>{
  for(const name of ["Totals","total","Total Goals","Goals Over/Under","Over/Under"]){
    const {market}=await marketsFor([{name,odds:[{hdp:2.5,over:1.9,under:1.95}]}]);
    assert.equal(market.best.totals["Over|2.5"]?.odds,1.9,name);
  }
  for(const name of ["Spread","spreads","Asian Handicap","asian_handicap","Handicap","Alternative Asian Handicap"]){
    const {market}=await marketsFor([{name,odds:[{hdp:-0.5,home:1.9,away:1.95}]}]);
    assert.equal(market.best.spreads["Alpha|-0.5"]?.odds,1.9,name);
  }
});

test("a half-time total is never priced as a full-time OU candidate",async()=>{
  const {market}=await marketsFor([
    {name:"ML",odds:[{home:2.1,draw:3.4,away:3.5}]},
    {name:"Totals HT",odds:[{hdp:1.5,over:3.2,under:1.35}]}
  ]);
  const table=[1,2].map((id,i)=>({team:{id},position:i+1,playedGames:20,goalsFor:30,goalsAgainst:28,points:28}));
  const finished=[];
  for(let i=0;i<120;i++)finished.push({utcDate:new Date(Date.parse(FIXTURE.utcDate)-(i+4)*86400000).toISOString(),homeTeam:{id:i%2?1:50},awayTeam:{id:i%2?60:2},score:{fullTime:{home:1,away:1}}});
  const context={standings:{standings:["TOTAL","HOME","AWAY"].map(type=>({type,table}))},finished};
  const result=analyseFixture(FIXTURE,context,{...market,agreement:100},{minEdge:4,minEv:5,minConfidence:0,minDataQuality:0,minStability:0});
  assert.equal(result.markets.some(m=>m.market==="OU"),false);
});

test("The Odds API: a matched event without quotes must not block the fallback cascade",()=>{
  const event=bookmakers=>({home_team:"Alpha",away_team:"Beta",commence_time:FIXTURE.utcDate,sport_key:"soccer_brazil_campeonato",bookmakers});
  assert.ok(odds.matchOddsEvent(FIXTURE,[event([])]),"the event itself matches");
  assert.equal(odds.matchQuotedOddsEvent(FIXTURE,[event([])]),null);
  assert.equal(odds.matchQuotedOddsEvent(FIXTURE,[event([{title:"b",markets:[{key:"h2h",outcomes:[]}]}])]),null);
  assert.ok(odds.matchQuotedOddsEvent(FIXTURE,[event([{title:"b",markets:[{key:"h2h",outcomes:[{name:"Alpha",price:2}]}]}])]));
});

const apiRow=(short,goals,score)=>({fixture:{id:5,date:"2026-08-20T18:00:00Z",status:{short}},league:{id:13,name:"CONMEBOL Libertadores",season:2024},
  teams:{home:{id:1,name:"Alpha"},away:{id:2,name:"Beta"}},goals,score});

test("API-Football: AET/PEN use the 90-minute score, FT is unchanged",async()=>{
  const cases=[
    [apiRow("AET",{home:2,away:1},{fulltime:{home:1,away:1},extratime:{home:1,away:0}}),{home:1,away:1}],
    [apiRow("PEN",{home:3,away:3},{fulltime:{home:2,away:2},extratime:{home:1,away:1},penalty:{home:4,away:2}}),{home:2,away:2}],
    [apiRow("AET",{home:1,away:0},{fulltime:{home:0,away:0}}),{home:0,away:0}],
    [apiRow("FT",{home:2,away:1},{fulltime:{home:2,away:1}}),{home:2,away:1}],
    [apiRow("PEN",{home:1,away:1},undefined),{home:1,away:1}]
  ];
  for(const [row,expected] of cases){
    configureApiFootball({cacheDir:tmp(),minGapMs:0,fetchImpl:async()=>ok({response:[row]})});
    assert.deepEqual((await getFinishedFixturesForDate("k","2026-08-20"))[0].score.fullTime,expected);
    assert.deepEqual((await getApiFootballCompetitionContext("k",13,2024)).finished[0].score.fullTime,expected);
    assert.deepEqual(extractFinishedMatches({r:[row]},"API_FOOTBALL")[0].score.fullTime,expected);
  }
});

test("a finished row with a missing score is dropped, never stored as 0:0",async()=>{
  const row=apiRow("FT",{home:null,away:null},{fulltime:{home:null,away:null}});
  configureApiFootball({cacheDir:tmp(),minGapMs:0,fetchImpl:async()=>ok({response:[row]})});
  assert.equal((await getFinishedFixturesForDate("k","2026-08-20")).length,0);
  assert.equal((await getApiFootballCompetitionContext("k",13,2024)).finished.length,0);
  const raw={id:1,utcDate:"2026-08-20T18:00:00Z",homeTeam:{name:"A"},awayTeam:{name:"B"}};
  assert.equal(normalizeHistoryMatch({...raw,score:{fullTime:{home:null,away:null}}},"FOOTBALL_DATA"),null);
  assert.deepEqual(normalizeHistoryMatch({...raw,score:{fullTime:{home:0,away:0}}},"FOOTBALL_DATA").score.fullTime,{home:0,away:0});
});

test("Football-Data: shootout goals reach neither live form context nor the cache backfill",async()=>{
  const base={status:"FINISHED",utcDate:"2026-08-20T18:00:00Z",homeTeam:{id:1,name:"LDU"},awayTeam:{id:2,name:"Palmeiras"}};
  const shootout={...base,id:1,score:{duration:"PENALTY_SHOOTOUT",fullTime:{home:6,away:6},regularTime:{home:3,away:2},penalties:{home:3,away:4}}};
  const regular={...base,id:2,score:{duration:"REGULAR",fullTime:{home:2,away:0}}};
  const missing={...base,id:3,score:{duration:"REGULAR",fullTime:{home:null,away:null}}};
  configureFootballData({cacheDir:tmp(),fetchImpl:async()=>ok({matches:[shootout,regular,missing]})});
  const context=await getCompetitionContext("t","CLI");
  assert.deepEqual(context.finished.map(m=>m.score.fullTime),[{home:3,away:2},{home:2,away:0}]);
  const normalized=extractFinishedMatches({matches:[shootout]},"FOOTBALL_DATA").map(m=>normalizeHistoryMatch(m,"FOOTBALL_DATA"));
  assert.deepEqual(normalized[0].score.fullTime,{home:3,away:2});
});

test("prediction logs keep N/A as null and record the chosen selection",()=>{
  const file=path.join(tmp(),"p.jsonl"),bets=path.join(tmp(),"b.jsonl"),now="2026-08-26T10:00:00Z";
  const row={...FIXTURE,category:"NEAR",consensusProbability:{home:.5,draw:.3,away:.2},dataQuality:60,stability:null,modelAgreement:null,sci:{score:50},
    best:{market:"1X2",label:"X",odds:3.6,probability:.3,fairOdds:3.33,marketFair:.26,edge:4,ev:8,confidence:60,fds:40}};
  updatePredictionHistory(file,[row],[],now);
  updatePredictionSnapshots(file,[row],now);
  updateMarketBetHistory(bets,[row],[],now);
  const events=readJsonl(file),snapshot=events.find(e=>e.type==="SNAPSHOT");
  assert.equal(events.find(e=>e.type==="PREDICTION").market.selection,"X");
  assert.equal(snapshot.stability,null);assert.equal(snapshot.modelAgreement,null);assert.equal(snapshot.line,null);
  assert.equal(snapshot.edge,4);
  assert.equal(readJsonl(bets)[0].stability,null);
});
