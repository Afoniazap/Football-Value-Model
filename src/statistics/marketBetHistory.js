import fs from "node:fs";
import path from "node:path";
import { asianSettlementOutcome, totalsSettlementOutcome } from "../engine/markets.js";
import { removeMarginThreeWay, removeMarginTwoWay } from "../engine/utils.js";
import { canonicalTeamName } from "../history/teamAliases.js";
import { matchHistoryRow } from "../history/resultMatching.js";

export const MARKET_BET_MODEL_VERSION="production-market-v1";

function readEvents(filePath){try{return fs.readFileSync(filePath,"utf8").split(/\r?\n/).filter(Boolean).map(JSON.parse);}catch{return [];}}
function appendEvents(filePath,events){if(!events.length)return;fs.mkdirSync(path.dirname(filePath),{recursive:true});fs.appendFileSync(filePath,`${events.map(JSON.stringify).join("\n")}\n`,"utf8");}
function finite(value){return value!==null&&value!==undefined&&value!==""&&Number.isFinite(Number(value));}
function normalizedLine(value){return finite(value)?Number(value):null;}
function marketKey(row){
  const best=row.best||{},kickoff=String(row.utcDate||row.kickoff||"").slice(0,16);
  return [kickoff,canonicalTeamName(row.home),canonicalTeamName(row.away),row.category,best.market,best.label||best.selection||"",normalizedLine(best.line)??"",MARKET_BET_MODEL_VERSION].join("|");
}
const historyMatch = matchHistoryRow;
function sideFromSelection(selection){return /^(П1|Ф1|home)/i.test(selection)?"home":/^(П2|Ф2|away)/i.test(selection)?"away":null;}
function settle(prediction,match){
  const status=String(match.status||"").toUpperCase();
  if(["CANCELLED","CANCELED","ABANDONED"].includes(status))return "VOID";
  if(status==="POSTPONED")return null;
  if(status&&!['FINISHED','FT','AET','PEN'].includes(status))return null;
  const home=Number(match.score?.fullTime?.home),away=Number(match.score?.fullTime?.away);
  if(!Number.isFinite(home)||!Number.isFinite(away))return null;
  const {market,selection,line}=prediction;
  if(market==="1X2")return selection==="П1"?(home>away?"WIN":"LOSS"):selection==="X"?(home===away?"WIN":"LOSS"):selection==="П2"?(away>home?"WIN":"LOSS"):null;
  if(market==="AH"){const side=sideFromSelection(selection);if(!side||!finite(line))return null;return asianSettlementOutcome(home,away,side,Number(line)).replace("LOSE","LOSS");}
  if(market==="OU"){const side=/^(ТБ|over)/i.test(selection)?"over":/^(ТМ|under)/i.test(selection)?"under":null;if(!side||!finite(line))return null;return totalsSettlementOutcome(home+away,side,Number(line)).replace("LOSE","LOSS");}
  if(market==="DNB"){const side=sideFromSelection(selection);if(!side)return null;if(home===away)return "PUSH";return side==="home"?(home>away?"WIN":"LOSS"):(away>home?"WIN":"LOSS");}
  if(market==="BTTS"){const yes=/да|yes/i.test(selection),hit=home>0&&away>0;return yes===hit?"WIN":"LOSS";}
  return null;
}
function profit(settlement,odds){return ({WIN:Number(odds)-1,HALF_WIN:(Number(odds)-1)/2,PUSH:0,HALF_LOSS:-.5,LOSS:-1,VOID:0})[settlement];}
// Reused by statistics/predictionHistory.js so grading a candidate's actual
// selected market (not just plain 1X2 win/draw/away) has one implementation.
export { settle as settleMarket, profit as profitForSettlement };

// No-vig probability of THIS candidate's own side, from the benchmarkMarketOdds
// already attached to every candidate by engine/markets.js (no new computation,
// no new request -- same de-vig helpers evaluateMarkets already uses).
function sideNoVigProbability(market,label,bmo){
  if(!bmo)return null;
  if(market==="1X2"){
    if(!finite(bmo.home)||!finite(bmo.draw)||!finite(bmo.away))return null;
    const fair=removeMarginThreeWay(Number(bmo.home),Number(bmo.draw),Number(bmo.away));
    return label==="X"?fair.draw:String(label).includes("1")?fair.home:String(label).includes("2")?fair.away:null;
  }
  if(market==="AH"){
    if(!finite(bmo.selection)||!finite(bmo.opposite))return null;
    return removeMarginTwoWay(Number(bmo.selection),Number(bmo.opposite))[0];
  }
  if(market==="OU"){
    if(!finite(bmo.over)||!finite(bmo.under))return null;
    const [pOver,pUnder]=removeMarginTwoWay(Number(bmo.over),Number(bmo.under));
    return /^(ТБ|over)/i.test(label)?pOver:/^(ТМ|under)/i.test(label)?pUnder:null;
  }
  return null;
}
// The label already encodes the line for OU/AH ("ТБ 2.5", "Ф1(-0.5)"), so
// matching on (market,label) alone is already a same-line match -- if the
// line moved, the old label simply stops appearing in row.markets and no
// further snapshot is recorded for it (see updateMarketBetMarketSnapshots).
function matchingCandidate(prediction,row){
  return (row.markets||[]).find(item=>item.market===prediction.market&&item.label===prediction.selection);
}
// Fixture identity only (no category/market/line) -- a pending bet is looked
// up by which match it is, since its own category can legitimately drift
// tick to tick (edge/EV moving with the odds) without that meaning it is a
// different bet for snapshot purposes.
function fixtureIdentity(row){return `${String(row.kickoff||row.utcDate||"").slice(0,16)}|${canonicalTeamName(row.home)}|${canonicalTeamName(row.away)}`;}

// Periodic, same-cadence, no-extra-request market snapshot for every pending
// (predicted, not yet graded, not yet kicked off) VALUE/NEAR bet -- generalizes
// shadow/dualShadow.js's h2hBenchmark idea to 1X2 *and* OU/AH. Only ever reads
// the already-computed row.markets of the current tick.
export function updateMarketBetMarketSnapshots(filePath,results,now=new Date().toISOString()){
  const events=readEvents(filePath);
  const graded=new Set(events.filter(row=>row.type==="MARKET_BET_RESULT").map(row=>row.snapshotKey));
  const pendingByFixture=new Map();
  for(const row of events){
    if(row.type!=="MARKET_BET_PREDICTION"||row.schemaVersion!==2||graded.has(row.snapshotKey))continue;
    const id=fixtureIdentity(row);
    if(!pendingByFixture.has(id))pendingByFixture.set(id,[]);
    pendingByFixture.get(id).push(row);
  }
  // Exact-duplicate guard only (same bet, same observation timestamp) -- not
  // a value-based dedup. candidate.odds (the best executable price) and the
  // noVig that benchmarkMarketOdds derives can move independently (different
  // source), and a confirmed-unchanged price on a fresh tick must still
  // update observedAt so a stale-looking last observation near kickoff
  // doesn't get misclassified as a distant proxy.
  const seen=new Set(events.filter(row=>row.type==="MARKET_BET_MARKET_SNAPSHOT").map(row=>`${row.snapshotKey}|${row.observedAt}`));
  const additions=[];
  for(const row of results||[]){
    if(new Date(row.utcDate)<=new Date(now))continue;
    // Same FRESH-only gate as shadow/dualShadow.js's h2hBenchmark: cached
    // STALE data (resolveMarketSnapshots can serve it hours-old during a
    // provider outage) must never be timestamped as "observed now" and
    // graded as a closing line.
    if(row.marketFreshness&&row.marketFreshness!=="FRESH")continue;
    const pending=pendingByFixture.get(fixtureIdentity(row));
    if(!pending)continue;
    for(const prediction of pending){
      const candidate=matchingCandidate(prediction,row);
      if(!candidate||!finite(candidate.odds))continue;
      const dedupeKey=`${prediction.snapshotKey}|${now}`;
      if(seen.has(dedupeKey))continue;
      seen.add(dedupeKey);
      const noVig=sideNoVigProbability(prediction.market,prediction.selection,candidate.benchmarkMarketOdds);
      additions.push({schemaVersion:1,type:"MARKET_BET_MARKET_SNAPSHOT",snapshotKey:prediction.snapshotKey,observedAt:now,odds:Number(candidate.odds),bookmaker:candidate.bookmaker||null,
        noVigProbability:Number.isFinite(noVig)?noVig:null,
        marketFreshness:row.marketFreshness||null,
        marketAgreement:Number.isFinite(row.marketAgreement)?row.marketAgreement:null,
        bookmakerCount:Number.isFinite(row.marketDiagnostic?.normalizedBookmakers)?row.marketDiagnostic.normalizedBookmakers:null,
        // 1X2-only, same scope as shadow/dualShadow.js's h2hBenchmark -- OU/AH
        // snapshots keep bookmakerQuotes empty (per-line per-book data is not
        // already computed anywhere upstream, unlike the 1X2 breakdown).
        bookmakerQuotes:prediction.market==="1X2"&&Array.isArray(row.marketBookmakerQuotes)?row.marketBookmakerQuotes:[]});
    }
  }
  appendEvents(filePath,additions);
  return additions.length;
}

// CLV for a single graded VALUE/NEAR bet. entry is the real recorded bet
// price/no-vig probability (prediction.odds / prediction.fairMarketProbability,
// both already stored at prediction time); closing is the latest same-line
// snapshot observed strictly before kickoff. Proximity to kickoff is never
// treated as confirmation of a genuine closing line -- see the comment in
// shadow/dualShadow.js's buildClvBenchmark for why: data is only captured
// once per refresh cycle, not continuously, so the last observation we have
// could still differ from the actual final tradable price even when it
// lands minutes before kickoff. Without an explicit confirmation mechanism
// (none exists today), every observation is labelled
// LAST_OBSERVED_PREMATCH_PROXY, never presented as a confirmed closing line.
function buildMarketBetClv(prediction,snapshotSeries){
  const pre=(snapshotSeries||[]).filter(row=>new Date(row.observedAt)<new Date(prediction.kickoff)).sort((a,b)=>new Date(a.observedAt)-new Date(b.observedAt));
  const base={market:prediction.market,selection:prediction.selection,line:prediction.line,
    entry:{odds:finite(prediction.odds)?Number(prediction.odds):null,noVig:finite(prediction.fairMarketProbability)?Number(prediction.fairMarketProbability):null,bookmaker:prediction.bookmaker||null,observedAt:prediction.createdAt,source:"PREDICTION_TIME"},
    closing:null,crossBookmaker:null,priceClvPercent:null,noVigClv:null,reason:null};
  if(!pre.length){base.reason="NO_PREMATCH_SNAPSHOT_AVAILABLE";return base;}
  const closingObs=pre.at(-1);
  base.closing={odds:closingObs.odds,noVig:closingObs.noVigProbability,observedAt:closingObs.observedAt,bookmaker:closingObs.bookmaker,
    lineType:"LAST_OBSERVED_PREMATCH_PROXY"};
  // Same best-cross-book-price convention as shadow/dualShadow.js -- flag,
  // rather than silently mix, when entry and closing came from different
  // bookmakers.
  if(base.entry.bookmaker&&base.closing.bookmaker)base.crossBookmaker=base.entry.bookmaker!==base.closing.bookmaker;
  // The first snapshot for a brand-new bet is normally recorded on the same
  // tick as the prediction itself (app.js runs updateMarketBetHistory before
  // updateMarketBetMarketSnapshots). If that same-tick snapshot is also the
  // LAST one ever recorded for this line (e.g. the line stopped being quoted
  // before any later tick could match it -- see matchingCandidate), it is not
  // independent evidence: it is a restatement of the entry price, not a
  // confirmed (even unchanged) observation closer to kickoff. Reporting 0%
  // CLV from it would fabricate a "no movement" finding from zero follow-up
  // data. Mirrors dualShadow.js's entryObs===closingObs handling.
  if(closingObs.observedAt===base.entry.observedAt){
    base.reason="SINGLE_OBSERVATION_NO_MOVEMENT_DATA";
    return base;
  }
  if(finite(base.entry.odds)&&finite(closingObs.odds)&&Number(closingObs.odds)>0){
    base.priceClvPercent=Number(((base.entry.odds/Number(closingObs.odds)-1)*100).toFixed(2));
  }
  if(finite(base.entry.noVig)&&finite(closingObs.noVigProbability)){
    base.noVigClv=Number((Number(closingObs.noVigProbability)-base.entry.noVig).toFixed(4));
  }
  if(base.priceClvPercent===null&&base.noVigClv===null&&!base.reason)base.reason="NO_COMPARABLE_QUOTE";
  return base;
}
function average(values){const rows=values.filter(Number.isFinite);return rows.length?rows.reduce((a,b)=>a+b,0)/rows.length:null;}
function summarizeClv(graded){
  const withClv=graded.filter(row=>row.clvBenchmark&&(Number.isFinite(row.clvBenchmark.priceClvPercent)||Number.isFinite(row.clvBenchmark.noVigClv)));
  const priceValues=withClv.map(row=>row.clvBenchmark.priceClvPercent).filter(Number.isFinite);
  const noVigValues=withClv.map(row=>row.clvBenchmark.noVigClv).filter(Number.isFinite);
  const lineTypeCounts=Object.fromEntries(["CLOSING_LINE","LAST_OBSERVED_PREMATCH_PROXY"].map(key=>[key,withClv.filter(row=>row.clvBenchmark.closing?.lineType===key).length]));
  return {coverage:withClv.length,sample:graded.length,
    averagePriceClvPercent:average(priceValues),averageNoVigClv:average(noVigValues),
    beatClosingPricePercent:priceValues.length?priceValues.filter(v=>v>0).length/priceValues.length:null,
    lineType:lineTypeCounts,
    crossBookmakerCount:withClv.filter(row=>row.clvBenchmark.crossBookmaker===true).length,
    unavailableReasons:Object.fromEntries([...new Set(graded.map(row=>row.clvBenchmark?.reason).filter(Boolean))].map(reason=>[reason,graded.filter(row=>row.clvBenchmark?.reason===reason).length]))};
}
function summarize(predictions,resultByKey){
  const graded=predictions.map(row=>resultByKey.get(row.snapshotKey)).filter(Boolean),settled=graded.filter(row=>row.settlement!=="VOID");
  const unitProfit=settled.reduce((sum,row)=>sum+row.unitProfit,0);
  return {predictions:predictions.length,completed:graded.length,pending:predictions.length-graded.length,stake:settled.length,unitProfit,roi:settled.length?unitProfit/settled.length:null,averageOdds:settled.length?settled.reduce((sum,row)=>sum+Number(predictions.find(pred=>pred.snapshotKey===row.snapshotKey)?.odds||0),0)/settled.length:null,
    outcomes:Object.fromEntries(["WIN","HALF_WIN","PUSH","HALF_LOSS","LOSS","VOID"].map(key=>[key,graded.filter(row=>row.settlement===key).length])),
    clv:summarizeClv(graded)};
}
const VALUE_ORIGINS=["FDS_FIRST","GATES_ONLY"];
export function valueOriginOf(row){
  return row.category==="VALUE" && VALUE_ORIGINS.includes(row.valueOrigin) ? row.valueOrigin : null;
}

export function buildMarketBetStatistics(events){
  const predictions=[...new Map(events.filter(row=>row.type==="MARKET_BET_PREDICTION"&&row.schemaVersion===2).map(row=>[row.snapshotKey,row])).values()];
  const resultByKey=new Map(events.filter(row=>row.type==="MARKET_BET_RESULT").map(row=>[row.snapshotKey,row]));
  const categories=Object.fromEntries(["VALUE","NEAR"].map(category=>[category,summarize(predictions.filter(row=>row.category===category),resultByKey)]));
  const values=predictions.filter(row=>row.category==="VALUE");
  const byValueOrigin=Object.fromEntries([...VALUE_ORIGINS,"UNKNOWN"].map(origin=>[
    origin,summarize(values.filter(row=>(valueOriginOf(row)??"UNKNOWN")===origin),resultByKey)
  ]));
  const byMarket=[...new Set(predictions.map(row=>row.market))].sort().map(market=>({market,...summarize(predictions.filter(row=>row.market===market),resultByKey)}));
  return {...summarize(predictions,resultByKey),categories,byValueOrigin,byMarket,ungradableLegacy:events.filter(row=>row.type==="MARKET_BET_PREDICTION"&&row.schemaVersion!==2).length};
}
export function loadMarketBetStatistics(filePath){return buildMarketBetStatistics(readEvents(filePath));}
export function updateMarketBetHistory(filePath,results,history,now=new Date().toISOString()){
  const events=readEvents(filePath),predicted=new Set(events.filter(row=>row.type==="MARKET_BET_PREDICTION").map(row=>row.snapshotKey)),graded=new Set(events.filter(row=>row.type==="MARKET_BET_RESULT").map(row=>row.snapshotKey)),additions=[];
  for(const row of results||[]){
    const best=row.best||{},snapshotKey=marketKey(row),selection=best.label||best.selection;
    if(!["VALUE","NEAR"].includes(row.category)||predicted.has(snapshotKey)||new Date(row.utcDate)<=new Date(now)||!selection||!finite(best.odds)||!finite(best.probability)||!finite(best.marketFair))continue;
    additions.push({schemaVersion:2,type:"MARKET_BET_PREDICTION",recordType:"PREDICTION",snapshotKey,modelVersion:MARKET_BET_MODEL_VERSION,fixtureId:String(row.id),createdAt:now,kickoff:row.utcDate,home:row.home,away:row.away,competition:row.competition,category:row.category,valueOrigin:valueOriginOf(row),
      market:best.market,selection,line:normalizedLine(best.line),odds:Number(best.odds),bookmaker:best.bookmaker||null,modelProbability:Number(best.probability),fairMarketProbability:Number(best.marketFair),edge:Number(best.edge),ev:Number(best.ev),confidence:Number(best.confidence),dataQuality:Number(row.dataQuality),stability:finite(row.stability)?Number(row.stability):null,fds:Number(best.fds),stakePercent:finite(best.stakePercent??row.stakePercent)?Number(best.stakePercent??row.stakePercent):null,
      marketFreshness:row.marketFreshness||null,marketAgreement:Number.isFinite(row.marketAgreement)?row.marketAgreement:null,
      bookmakerCount:Number.isFinite(row.marketDiagnostic?.normalizedBookmakers)?row.marketDiagnostic.normalizedBookmakers:null,quoteFetchedAt:row.marketFetchedAt||null,
      bookmakerQuotes:best.market==="1X2"&&Array.isArray(row.marketBookmakerQuotes)?row.marketBookmakerQuotes:[]});
    predicted.add(snapshotKey);
  }
  const snapshotSeriesByKey=new Map();
  for(const row of events)if(row.type==="MARKET_BET_MARKET_SNAPSHOT"){if(!snapshotSeriesByKey.has(row.snapshotKey))snapshotSeriesByKey.set(row.snapshotKey,[]);snapshotSeriesByKey.get(row.snapshotKey).push(row);}
  for(const prediction of [...events,...additions].filter(row=>row.type==="MARKET_BET_PREDICTION"&&row.schemaVersion===2)){
    if(graded.has(prediction.snapshotKey)||new Date(prediction.kickoff)>=new Date(now))continue;
    const match=historyMatch(prediction,history);if(!match)continue;
    const settlement=settle(prediction,match);if(!settlement)continue;
    additions.push({schemaVersion:2,type:"MARKET_BET_RESULT",recordType:"RESULT",snapshotKey:prediction.snapshotKey,fixtureId:prediction.fixtureId,gradedAt:now,settlement,unitStake:settlement==="VOID"?0:1,unitProfit:profit(settlement,prediction.odds),score:match.score?.fullTime||null,resultSource:match.provenance?.source||match.provenance?.sources?.[0]||"LOCAL_HISTORY",
      clvBenchmark:buildMarketBetClv(prediction,snapshotSeriesByKey.get(prediction.snapshotKey))});
    graded.add(prediction.snapshotKey);
  }
  appendEvents(filePath,additions);return buildMarketBetStatistics([...events,...additions]);
}
