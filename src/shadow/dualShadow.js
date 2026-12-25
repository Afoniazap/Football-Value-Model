import fs from "node:fs";
import path from "node:path";
import { canonicalTeamName } from "../history/teamAliases.js";
import { matchHistoryRow } from "../history/resultMatching.js";
import { buildChallenger, CHALLENGER_MODEL_VERSION } from "./challenger.js";
import { buildBaselineV2H, BASELINE_V2_H_MODEL_VERSION } from "./baselineV2H.js";

export const PRODUCTION_SHADOW_VERSION="production-baseline-v1";
export const STRONG_DISAGREEMENT_THRESHOLD=.10;
const KEYS=["home","draw","away"];

function valid(p){return KEYS.every(key=>Number.isFinite(p?.[key]))&&Math.abs(KEYS.reduce((sum,key)=>sum+p[key],0)-1)<.02;}
function fixtureKey(row){return `${String(row.kickoff||row.utcDate||"").slice(0,16)}|${canonicalTeamName(row.home)}|${canonicalTeamName(row.away)}`;}
function snapshotKey(row){return `${fixtureKey(row)}|dual-shadow-v1`;}
function read(file){try{return fs.readFileSync(file,"utf8").split(/\r?\n/).filter(Boolean).map(JSON.parse);}catch{return [];}}
function append(file,rows){if(!rows.length)return;fs.mkdirSync(path.dirname(file),{recursive:true});fs.appendFileSync(file,`${rows.map(JSON.stringify).join("\n")}\n`,"utf8");}
function top(p){return [...KEYS].sort((a,b)=>p[b]-p[a])[0];}
function actual(match){const h=Number(match?.score?.fullTime?.home),a=Number(match?.score?.fullTime?.away);return !Number.isFinite(h)||!Number.isFinite(a)?null:h>a?"home":h<a?"away":"draw";}
const historyMatch = matchHistoryRow;
function metrics(p,result){const probability=Math.max(1e-12,p[result]);return {brier:KEYS.reduce((sum,key)=>sum+(p[key]-(key===result?1:0))**2,0),logLoss:-Math.log(probability),topPickCorrect:top(p)===result};}
function gap(a,b){return valid(a)&&valid(b)?Math.max(...KEYS.map(key=>Math.abs(a[key]-b[key]))):null;}
function h2hBenchmark(row,observedAt){
  if(row.marketFreshness&&row.marketFreshness!=="FRESH")return null;
  const prices={},bookmakers={};
  for(const item of row.markets||[]){
    if(item.market!=="1X2"||!Number.isFinite(item.odds))continue;
    const side=item.label==="X"?"draw":String(item.label).includes("1")?"home":String(item.label).includes("2")?"away":null;
    if(!side)continue;
    prices[side]=item.odds;bookmakers[side]=item.bookmaker||null;
  }
  if(!KEYS.every(key=>Number.isFinite(prices[key])))return null;
  const raw=Object.fromEntries(KEYS.map(key=>[key,1/prices[key]])),sum=KEYS.reduce((n,key)=>n+raw[key],0);
  // marketAgreement/bookmakerCount/fetchedAt are already computed upstream
  // (extractMarkets/computeBenchmark in connectors/odds.js, surfaced on the
  // analysis row) -- captured here verbatim, no new computation or request.
  // bookmakers is per-side: the best home/draw/away price can each come from
  // a different book even within the same scan, so there is no single "the"
  // bookmaker for a 1X2 row -- CLV reads the one for its own selected side.
  return {odds:prices,noVig:Object.fromEntries(KEYS.map(key=>[key,raw[key]/sum])),observedAt,source:row.marketSource||null,benchmarkOnly:true,
    bookmakers,
    marketAgreement:Number.isFinite(row.marketAgreement)?row.marketAgreement:null,
    bookmakerCount:Number.isFinite(row.marketDiagnostic?.normalizedBookmakers)?row.marketDiagnostic.normalizedBookmakers:null,
    quoteFetchedAt:row.marketFetchedAt||null,
    bookmakerQuotes:Array.isArray(row.marketBookmakerQuotes)?row.marketBookmakerQuotes:[]};
}

// Side label convention mirrors h2hBenchmark's own parsing ("X"=draw, label
// containing "1"=home, containing "2"=away) so CLV always reads the same
// side the production candidate's own label already encodes.
function sideFromLabel(label){
  if(label==null)return null;
  const text=String(label);
  if(text==="X")return "draw";
  if(text.includes("1"))return "home";
  if(text.includes("2"))return "away";
  return null;
}

// CLV (closing-line value), 1X2-only (the only market this file tracks a
// pre-match price series for). Never reads a benchmark observed at/after
// kickoff (`pre` filter below) -- enforces the no-post-kickoff rule
// independently of callers. `entry` price is the REAL recorded bet price
// (prediction.marketBenchmark.odds, logged once at first-seen); `closing`
// is the latest pre-kickoff observation in the existing benchmark series.
// A >90min gap between the latest observation and kickoff means we never
// actually captured a true closing line -- labelled as a proxy, not
// silently presented as one.
function buildClvBenchmark(prediction,benchmarkSeries,kickoff,actualResult){
  const pre=(benchmarkSeries||[]).filter(row=>new Date(row.observedAt)<new Date(kickoff)).sort((a,b)=>new Date(a.observedAt)-new Date(b.observedAt));
  // No fallback to the model's top-probability side: analyseFixture() picks
  // `best` by FDS, not raw probability rank, so a value bet can legitimately
  // be on a different outcome. A legacy record from before marketBenchmark.
  // selection was fixed (it used to read a field that never existed) has no
  // reliable way to recover which side was actually bet -- guessing would
  // silently compare entry/closing odds for the wrong outcome.
  const side=sideFromLabel(prediction.marketBenchmark?.selection);
  const market=prediction.marketBenchmark?.market||null;
  const base={market,selection:side,line:null,outcome:actualResult,
    entry:{odds:Number.isFinite(prediction.marketBenchmark?.odds)?prediction.marketBenchmark.odds:null,bookmaker:prediction.marketBenchmark?.bookmaker||null,observedAt:prediction.createdAt,source:"PREDICTION_TIME"},
    closing:null,crossBookmaker:null,priceClvPercent:null,noVigClv:null,reason:null};
  if(!side){base.reason="SELECTION_UNKNOWN_LEGACY_RECORD";return base;}
  if(market!=="1X2"){base.reason="NON_1X2_MARKET_NOT_SUPPORTED";return base;}
  if(!pre.length){base.reason="NO_PREMATCH_BENCHMARK_AVAILABLE";return base;}
  const closingObs=pre.at(-1),entryObs=pre[0];
  // Proximity to kickoff is not confirmation of a true closing line: data is
  // only captured once per refresh cycle, not continuously, so the last
  // observation we happen to have could still differ from the actual final
  // tradable price even when it lands minutes before kickoff -- a feed that
  // stalls early can coincidentally leave its last tick close in time, and
  // we have no independent signal that the price didn't move after our last
  // capture. There is currently no mechanism (e.g. a dedicated at-kickoff
  // poll) that actually confirms the final price, so every observation is
  // labelled LAST_OBSERVED_PREMATCH_PROXY. CLOSING_LINE is kept as a defined
  // value for when such a confirmation mechanism exists.
  base.closing={odds:closingObs.closingCandidate.odds?.[side]??null,noVig:closingObs.closingCandidate.noVig?.[side]??null,
    bookmaker:closingObs.closingCandidate.bookmakers?.[side]??null,
    observedAt:closingObs.observedAt,source:closingObs.closingCandidate.source||null,
    lineType:"LAST_OBSERVED_PREMATCH_PROXY"};
  // Entry is the best cross-book price at prediction time (price-shopping,
  // the standard "best available" CLV convention); closing is the best
  // cross-book price just before kickoff. When both bookmaker identities are
  // known and differ, flag it rather than silently treat it as a same-book
  // price move -- real data today is almost always single-source, but this
  // must not go unnoticed if/when multi-bookmaker coverage grows.
  if(base.entry.bookmaker&&base.closing.bookmaker)base.crossBookmaker=base.entry.bookmaker!==base.closing.bookmaker;
  // Price CLV's "entry" is prediction.marketBenchmark.odds -- independent of
  // the benchmark series -- so it only needs the closing observation to be
  // genuinely later than the real entry time (prediction.createdAt), not a
  // second benchmark-series entry. A single benchmark tick that lands AFTER
  // entry (e.g. the prediction was recorded while STALE, so h2hBenchmark
  // skipped that tick, and the next tick is the first ever captured) is
  // still real follow-up evidence. Only a closing observation at or before
  // the real entry time (no observation after entry at all) has to be
  // rejected, to avoid fabricating a "0% move" from the entry tick restated
  // as its own closing price.
  if(new Date(closingObs.observedAt)>new Date(prediction.createdAt)&&Number.isFinite(base.entry.odds)&&Number.isFinite(base.closing.odds)&&base.closing.odds>0){
    base.priceClvPercent=Number(((base.entry.odds/base.closing.odds-1)*100).toFixed(2));
  }
  if(entryObs===closingObs){
    base.reason=(base.reason?base.reason+";":"")+"SINGLE_OBSERVATION_NO_MOVEMENT_DATA";
  }else if((new Date(entryObs.observedAt)-new Date(prediction.createdAt))/60000>90){
    // If the market was STALE right when the bet was recorded, h2hBenchmark
    // skips that tick entirely, so the first available benchmark can be
    // hours or days after the real entry (prediction.createdAt/marketBenchmark
    // .odds, used for price CLV). Using it as the entry no-vig reference
    // would silently measure a shorter, later window than price CLV claims
    // to describe the same bet over -- flag it instead of fabricating a number.
    base.reason=(base.reason?base.reason+";":"")+"NO_PREMATCH_BENCHMARK_AT_ENTRY";
  }else{
    const entryNoVig=entryObs.closingCandidate.noVig?.[side]??null;
    if(Number.isFinite(entryNoVig)&&Number.isFinite(base.closing.noVig))base.noVigClv=Number((base.closing.noVig-entryNoVig).toFixed(4));
  }
  if(base.priceClvPercent===null&&base.noVigClv===null&&!base.reason)base.reason="NO_COMPARABLE_QUOTE";
  return base;
}

export function buildDualShadow(fixture,context,productionProbability){
  if(!valid(productionProbability))return null;
  const challenger=buildChallenger(fixture,context),v2h=buildBaselineV2H(fixture,context);
  if(!valid(challenger)||!valid(v2h))return null;
  return {
    production:{version:PRODUCTION_SHADOW_VERSION,probability:{...productionProbability}},
    challenger:{version:CHALLENGER_MODEL_VERSION,probability:challenger},
    v2h:{version:BASELINE_V2_H_MODEL_VERSION,probability:v2h},
    disagreement:{productionChallenger:gap(productionProbability,challenger),productionV2H:gap(productionProbability,v2h),challengerV2H:gap(challenger,v2h)}
  };
}

function average(values){const rows=values.filter(Number.isFinite);return rows.length?rows.reduce((a,b)=>a+b,0)/rows.length:null;}
function summarizeModel(predictions,results,key){
  const graded=results.filter(row=>row.metrics?.[key]);
  return {predictions:predictions.filter(row=>valid(row.models?.[key]?.probability)).length,completed:graded.length,accuracy:graded.length?graded.filter(row=>row.metrics[key].topPickCorrect).length/graded.length:null,brier:average(graded.map(row=>row.metrics[key].brier)),logLoss:average(graded.map(row=>row.metrics[key].logLoss)),meanDrawProbability:average(predictions.map(row=>row.models?.[key]?.probability?.draw)),meanMaxProbability:average(predictions.map(row=>row.models?.[key]?.probability&&Math.max(...KEYS.map(k=>row.models[key].probability[k]))))};
}
// CLV is a market-level stat (one per fixture, not per shadow model), so it
// lives once per summarySet rather than inside summarizeModel.
function summarizeClv(results){
  const withClv=results.filter(row=>row.clvBenchmark&&(Number.isFinite(row.clvBenchmark.priceClvPercent)||Number.isFinite(row.clvBenchmark.noVigClv)));
  const priceValues=withClv.map(row=>row.clvBenchmark.priceClvPercent).filter(Number.isFinite);
  const noVigValues=withClv.map(row=>row.clvBenchmark.noVigClv).filter(Number.isFinite);
  const lineType=Object.fromEntries(["CLOSING_LINE","LAST_OBSERVED_PREMATCH_PROXY"].map(key=>[key,withClv.filter(row=>row.clvBenchmark.closing?.lineType===key).length]));
  return {coverage:withClv.length,sample:results.length,
    averagePriceClvPercent:average(priceValues),averageNoVigClv:average(noVigValues),
    beatClosingPricePercent:priceValues.length?priceValues.filter(v=>v>0).length/priceValues.length:null,
    lineType,
    crossBookmakerCount:withClv.filter(row=>row.clvBenchmark.crossBookmaker===true).length};
}
function summarySet(predictions,results){return {sample:results.length,production:summarizeModel(predictions,results,"production"),challenger:summarizeModel(predictions,results,"challenger"),v2h:summarizeModel(predictions,results,"v2h"),clv:summarizeClv(results)};}
function grouped(predictions,results,group){
  const groupByKey=new Map(predictions.map(row=>[row.snapshotKey,group(row)]));
  return Object.fromEntries([...new Set(groupByKey.values())].map(name=>[name,summarySet(predictions.filter(row=>groupByKey.get(row.snapshotKey)===name),results.filter(row=>groupByKey.get(row.snapshotKey)===name))]));
}

export function buildDualShadowStatistics(events){
  const predictions=events.filter(row=>row.type==="SHADOW_PREDICTION"),results=events.filter(row=>row.type==="SHADOW_RESULT");
  const resultByKey=new Map(results.map(row=>[row.snapshotKey,row]));
  const completedPredictions=predictions.filter(row=>resultByKey.has(row.snapshotKey));
  const completedResults=completedPredictions.map(row=>resultByKey.get(row.snapshotKey));
  const band=row=>{const max=Math.max(...KEYS.map(key=>row.models.production.probability[key]));return max>=.8?"80%+":max>=.7?"70-79%":max>=.6?"60-69%":"<60%";};
  const strong=completedPredictions.filter(row=>Object.values(row.disagreement||{}).some(value=>value>STRONG_DISAGREEMENT_THRESHOLD));
  const strongResults=strong.map(row=>resultByKey.get(row.snapshotKey)).filter(Boolean);
  return {predictions:predictions.length,completed:results.length,pending:Math.max(0,predictions.length-results.length),progress:{completed:results.length,minimum:300,preferred:500},promotionReady:results.length>=300,status:results.length>=300?"REVIEW_READY":"OBSERVE",actualDrawRate:results.length?results.filter(row=>row.actual==="draw").length/results.length:null,...summarySet(predictions,results),byLeague:grouped(predictions,results,row=>row.competition||"UNKNOWN"),byBand:grouped(predictions,results,band),drawMatches:summarySet(completedPredictions.filter(row=>resultByKey.get(row.snapshotKey)?.actual==="draw"),completedResults.filter(row=>row.actual==="draw")),strongDisagreement:summarySet(strong,strongResults),byProductionCategory:grouped(predictions.filter(row=>["VALUE","NEAR"].includes(row.productionCategory)),results.filter(row=>["VALUE","NEAR"].includes(row.productionCategory)),row=>row.productionCategory||"OTHER")};
}
export function loadDualShadowStatistics(file){return buildDualShadowStatistics(read(file));}

export function updateDualShadowHistory(file,fixtures,history,now=new Date().toISOString()){
  const events=read(file),predictions=events.filter(row=>row.type==="SHADOW_PREDICTION"),known=new Set(predictions.map(row=>row.snapshotKey)),graded=new Set(events.filter(row=>row.type==="SHADOW_RESULT").map(row=>row.snapshotKey)),benchmarks=events.filter(row=>row.type==="SHADOW_MARKET_BENCHMARK"),additions=[];
  for(const row of fixtures||[]){
    if(!row.shadow||new Date(row.utcDate)<=new Date(now))continue;
    const key=snapshotKey(row);if(known.has(key))continue;
    additions.push({schemaVersion:1,type:"SHADOW_PREDICTION",snapshotKey:key,createdAt:now,kickoff:row.utcDate,fixtureId:String(row.id),home:row.home,away:row.away,competition:row.competition,competitionCode:row.competitionCode||null,productionCategory:row.category,models:row.shadow,disagreement:row.shadow.disagreement,marketBenchmark:row.best?{odds:row.best.odds,market:row.best.market,selection:row.best.label,bookmaker:row.best.bookmaker||null,benchmarkOnly:true}:null});known.add(key);
  }
  // No value-based dedup: a confirmed-unchanged price on a later fresh tick
  // must still update observedAt, or a genuine closing-time observation
  // (prices simply didn't move) gets misclassified as a distant proxy
  // because the last *stored* observation is still the old, stale timestamp.
  // Only an exact repeat of the same tick (same snapshotKey+observedAt) is
  // suppressed.
  const seenBenchmarkTicks=new Set(benchmarks.map(row=>`${row.snapshotKey}|${row.observedAt}`));
  for(const row of fixtures||[]){
    if(!row.shadow||new Date(row.utcDate)<=new Date(now))continue;const key=snapshotKey(row),market=h2hBenchmark(row,now);if(!market)continue;
    const dedupeKey=`${key}|${now}`;if(seenBenchmarkTicks.has(dedupeKey))continue;seenBenchmarkTicks.add(dedupeKey);
    additions.push({schemaVersion:1,type:"SHADOW_MARKET_BENCHMARK",snapshotKey:key,observedAt:now,closingCandidate:market});
  }
  for(const prediction of [...predictions,...additions.filter(row=>row.type==="SHADOW_PREDICTION")]){
    if(graded.has(prediction.snapshotKey)||new Date(prediction.kickoff)>=new Date(now))continue;
    const match=historyMatch(prediction,history),result=actual(match);if(!result)continue;
    const benchmarkSeries=[...benchmarks,...additions].filter(row=>row.type==="SHADOW_MARKET_BENCHMARK"&&row.snapshotKey===prediction.snapshotKey);
    const closing=benchmarkSeries.filter(row=>new Date(row.observedAt)<new Date(prediction.kickoff)).at(-1)?.closingCandidate||null;
    additions.push({schemaVersion:1,type:"SHADOW_RESULT",snapshotKey:prediction.snapshotKey,gradedAt:now,fixtureId:prediction.fixtureId,home:prediction.home,away:prediction.away,competition:prediction.competition,productionCategory:prediction.productionCategory,actual:result,score:match.score.fullTime,metrics:{production:metrics(prediction.models.production.probability,result),challenger:metrics(prediction.models.challenger.probability,result),v2h:metrics(prediction.models.v2h.probability,result)},marketBenchmark:closing?{closingNoVig:closing.noVig,observedAt:closing.observedAt,source:closing.source,benchmarkOnly:true}:null,clvBenchmark:buildClvBenchmark(prediction,benchmarkSeries,prediction.kickoff,result),resultSource:match.provenance?.source||match.provenance?.sources?.[0]||"LOCAL_HISTORY"});graded.add(prediction.snapshotKey);
  }
  append(file,additions);return buildDualShadowStatistics([...events,...additions]);
}
