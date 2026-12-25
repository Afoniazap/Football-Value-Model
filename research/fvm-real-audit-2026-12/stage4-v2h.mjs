#!/usr/bin/env node
// Этап 4 — V2H Decision Shadow на реальных данных + сравнение с V3 Shadow.
// Переиспользует формулы из research/v2h-decision-shadow-2026-10-24/
// (построены в этой же переписке 2026-10-24): Edge/EV -- дословная копия
// evaluateTwoWay; Confidence/FDS -- РЕАЛЬНАЯ decisionMetrics (read-only
// динамический импорт из --repo, не копируется и не меняется); гейт
// VALUE/NEAR/NO_BET -- зеркало analyse.js, пороги -- из .env.example
// (MIN_EDGE_PP=4, MIN_EV_PERCENT=5, MIN_CONFIDENCE=70, MIN_DATA_QUALITY=70,
// MIN_STABILITY=70), не придуманы и не взяты из памяти без проверки.

import path from "node:path";
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { readJsonl, mean, blockBootstrapCI, drawdownAndStreak } from "./lib.mjs";

const LOGS = process.argv[2] || "/home/user/fvm-audit/logs";
const REPO = process.argv[3]; // read-only checkout for decisionMetrics
const OUT = process.argv[4] || "./out";
fs.mkdirSync(OUT, { recursive: true });

const THRESHOLDS = { minEdge: 4, minEv: 5, minConfidence: 70, minDataQuality: 70, minStability: 70 };
const SIDES = ["home", "draw", "away"];
const DUAL_SHADOW_SUFFIX = "|dual-shadow-v1";

function edgeFromProbability(p, marketFair) { return Number.isFinite(p) && Number.isFinite(marketFair) ? (p - marketFair) * 100 : null; }
function evFromProbability(p, odds) { return Number.isFinite(p) && Number.isFinite(odds) ? (p * odds - 1) * 100 : null; }
function stripSuffix(key) { return typeof key === "string" && key.endsWith(DUAL_SHADOW_SUFFIX) ? key.slice(0, -DUAL_SHADOW_SUFFIX.length) : null; }
function latestBefore(events, kickoffIso, timeField) {
  const kickoffMs = new Date(kickoffIso).getTime();
  const eligible = events.filter(e => { const t = new Date(e[timeField]).getTime(); return Number.isFinite(t) && t < kickoffMs; });
  if (!eligible.length) return null;
  return eligible.reduce((latest, e) => (new Date(e[timeField]) > new Date(latest[timeField]) ? e : latest));
}

async function loadDecisionMetrics(repoPath) {
  if (!repoPath) return null;
  const mod = await import(pathToFileURL(path.resolve(repoPath, "src/engine/markets.js")).href);
  return typeof mod.decisionMetrics === "function" ? mod.decisionMetrics : null;
}

function classifyCategory(candidate, dataQuality, stability) {
  if (!candidate || !Number.isFinite(candidate.edge) || !Number.isFinite(candidate.ev) || !Number.isFinite(candidate.confidence)) return { category: "NO_BET", dataAvailable: false };
  if (!Number.isFinite(dataQuality) || !Number.isFinite(stability)) return { category: "NO_BET", dataAvailable: false };
  const passes = candidate.edge >= THRESHOLDS.minEdge && candidate.ev >= THRESHOLDS.minEv && candidate.confidence >= THRESHOLDS.minConfidence && dataQuality >= THRESHOLDS.minDataQuality && stability >= THRESHOLDS.minStability;
  if (passes) return { category: "VALUE", dataAvailable: true };
  const near = candidate.edge >= THRESHOLDS.minEdge - 2 && candidate.ev >= THRESHOLDS.minEv - 3 && candidate.confidence >= THRESHOLDS.minConfidence - 8;
  return { category: near ? "NEAR" : "NO_BET", dataAvailable: true };
}

async function main() {
  const dualShadow = readJsonl(path.join(LOGS, "dual-shadow.jsonl"));
  const predictionHistory = readJsonl(path.join(LOGS, "predictions.jsonl"));
  const v3Shadow = readJsonl(path.join(LOGS, "v3-shadow.jsonl"));

  const decisionMetricsFn = await loadDecisionMetrics(REPO);
  console.log(`decisionMetrics: ${decisionMetricsFn ? "REAL (src/engine/markets.js, read-only import)" : "НЕ ЗАГРУЖЕНА -- передайте --repo"}`);

  const predictions = dualShadow.filter(e => e.type === "SHADOW_PREDICTION");
  const results = dualShadow.filter(e => e.type === "SHADOW_RESULT");
  const benchmarks = dualShadow.filter(e => e.type === "SHADOW_MARKET_BENCHMARK");
  const resultByKey = new Map(results.map(r => [r.snapshotKey, r]));
  const snapshots = predictionHistory.filter(e => e.type === "SNAPSHOT");
  const snapByFixtureKey = new Map();
  for (const s of snapshots) { (snapByFixtureKey.get(s.fixtureKey) || snapByFixtureKey.set(s.fixtureKey, []).get(s.fixtureKey)).push(s); }

  const rows = [];
  for (const p of predictions) {
    const result = resultByKey.get(p.snapshotKey);
    if (!result) continue; // not yet graded
    const fixtureKey = stripSuffix(p.snapshotKey);
    const snapCandidates = fixtureKey ? (snapByFixtureKey.get(fixtureKey) || []) : [];
    const snap = latestBefore(snapCandidates, p.kickoff, "createdAt");
    const bench = latestBefore(benchmarks.filter(b => b.snapshotKey === p.snapshotKey), p.kickoff, "observedAt");
    const closing = bench?.closingCandidate || null;
    const hasBenchmark = Boolean(closing?.odds && closing?.noVig && SIDES.every(s => Number.isFinite(closing.odds[s]) && Number.isFinite(closing.noVig[s])));
    const v2hProbability = p.models?.v2h?.probability;
    const productionProbability = p.models?.production?.probability;
    let v2hBest = null, v2hCategory = { category: "NO_BET", dataAvailable: false };
    if (hasBenchmark && v2hProbability && decisionMetricsFn && snap) {
      const candidates = SIDES.map(side => {
        const prob = v2hProbability[side], odds = closing.odds[side], fair = closing.noVig[side];
        return { side, probability: prob, odds, edge: edgeFromProbability(prob, fair), ev: evFromProbability(prob, odds) };
      });
      const withMetrics = candidates.map(c => {
        if (!Number.isFinite(c.edge) || !Number.isFinite(c.ev)) return { ...c, confidence: null, fds: null };
        return { ...c, ...decisionMetricsFn(c, snap.dataQuality, snap.modelAgreement, snap.stability, null, Array.isArray(snap.redFlags) ? snap.redFlags : []) };
      }).filter(c => Number.isFinite(c.fds));
      v2hBest = withMetrics.length ? withMetrics.sort((a, b) => b.fds - a.fds)[0] : null;
      v2hCategory = classifyCategory(v2hBest, snap.dataQuality, snap.stability);
    }
    rows.push({
      snapshotKey: p.snapshotKey, fixtureKey, kickoff: p.kickoff, competitionCode: p.competitionCode || p.competition || "UNKNOWN",
      productionCategory: p.productionCategory, actual: result.actual,
      productionMetrics: result.metrics?.production, v2hMetrics: result.metrics?.v2h, challengerMetrics: result.metrics?.challenger,
      hasBenchmark, v2hBest, v2hCategory: v2hCategory.category, v2hDataAvailable: v2hCategory.dataAvailable,
      benchmarkOdds: hasBenchmark ? closing.odds : null
    });
  }

  // --- Калибровка: реальные, уже посчитанные metrics (не пересчитываются) ---
  const withMetrics = rows.filter(r => r.productionMetrics && r.v2hMetrics);
  const brierDiffs = withMetrics.map(r => r.productionMetrics.brier - r.v2hMetrics.brier);
  const logLossDiffs = withMetrics.map(r => r.productionMetrics.logLoss - r.v2hMetrics.logLoss);
  const calibration = {
    n: withMetrics.length,
    meanProductionBrier: Number(mean(withMetrics.map(r => r.productionMetrics.brier)).toFixed(4)),
    meanV2HBrier: Number(mean(withMetrics.map(r => r.v2hMetrics.brier)).toFixed(4)),
    brierDiffCI: blockBootstrapCI(brierDiffs),
    meanProductionLogLoss: Number(mean(withMetrics.map(r => r.productionMetrics.logLoss)).toFixed(4)),
    meanV2HLogLoss: Number(mean(withMetrics.map(r => r.v2hMetrics.logLoss)).toFixed(4)),
    logLossDiffCI: blockBootstrapCI(logLossDiffs)
  };

  // --- Расхождения категорий ---
  const reconstructed = rows.filter(r => r.hasBenchmark && r.v2hBest);
  const transitionMatrix = {};
  const CATS = ["VALUE", "NEAR", "WAIT", "NO_BET"];
  for (const from of CATS) { transitionMatrix[from] = {}; for (const to of CATS) transitionMatrix[from][to] = 0; }
  for (const r of reconstructed) { const from = CATS.includes(r.productionCategory) ? r.productionCategory : "WAIT"; transitionMatrix[from][r.v2hCategory] += 1; }

  // --- Контрфактуальный backtest V2H (реальные коэффициенты/исходы, только VALUE, только 1X2) ---
  const v2hValueBets = reconstructed.filter(r => r.v2hCategory === "VALUE" && SIDES.includes(r.v2hBest.side) && Number.isFinite(r.v2hBest.odds));
  const v2hProfits = v2hValueBets.map(r => r.v2hBest.side === r.actual ? r.v2hBest.odds - 1 : -1);
  const v2hBacktest = { n: v2hValueBets.length, wins: v2hProfits.filter(p => p > 0).length, netProfitUnits: Number(v2hProfits.reduce((a, b) => a + b, 0).toFixed(2)), roi: v2hProfits.length ? Number((v2hProfits.reduce((a, b) => a + b, 0) / v2hProfits.length).toFixed(4)) : null };
  const v2hOrdered = v2hValueBets.map((r, i) => ({ profit: v2hProfits[i], kickoff: r.kickoff })).sort((a, b) => new Date(a.kickoff) - new Date(b.kickoff));
  v2hBacktest.drawdownAndStreak = drawdownAndStreak(v2hOrdered.map(r => r.profit));
  v2hBacktest.roiCI = blockBootstrapCI(v2hOrdered.map(r => r.profit), { blockSize: Math.max(2, Math.min(10, Math.floor(v2hOrdered.length / 3) || 2)) });

  // Production's own real backtest, RESTRICTED to the SAME overlapping fixtureKey set (apples-to-apples), from market-bets.jsonl
  const marketBets = readJsonl(path.join(LOGS, "market-bets.jsonl"));
  const mbPred = marketBets.filter(e => e.type === "MARKET_BET_PREDICTION");
  const mbResult = new Map(marketBets.filter(e => e.type === "MARKET_BET_RESULT").map(e => [e.snapshotKey, e]));
  const overlapFixtureKeys = new Set(reconstructed.map(r => r.fixtureKey));
  function mbFixtureKey(b) { return `${String(b.kickoff).slice(0, 16)}|${b.home.toLowerCase()}|${b.away.toLowerCase()}`; }
  const productionOverlap = mbPred.filter(b => b.market === "1X2" && overlapFixtureKeys.has(mbFixtureKey(b))).map(b => ({ ...b, result: mbResult.get(b.snapshotKey) })).filter(b => b.result);
  const productionOverlapProfits = productionOverlap.map(b => b.result.unitProfit).filter(Number.isFinite);
  const productionOverlapBacktest = { n: productionOverlap.length, netProfitUnits: Number(productionOverlapProfits.reduce((a, b) => a + b, 0).toFixed(2)), roi: productionOverlapProfits.length ? Number((productionOverlapProfits.reduce((a, b) => a + b, 0) / productionOverlapProfits.length).toFixed(4)) : null, note: "n мал -- это те же реальные 1X2 VALUE-ставки Production, что и в Этапе 2, но ограниченные пересечением с матчами, где есть dual-shadow benchmark" };

  // --- V3 Shadow: калибровка (готовые metrics, не пересчитываются) ---
  const v3Results = v3Shadow.filter(e => e.type === "V3_RESULT");
  const v3BrierDiffs = v3Results.map(r => r.metrics?.production?.brier - r.metrics?.v3?.brier).filter(Number.isFinite);
  const v3Calibration = {
    n: v3Results.length,
    meanProductionBrier: Number(mean(v3Results.map(r => r.metrics?.production?.brier)).toFixed(4)),
    meanV3Brier: Number(mean(v3Results.map(r => r.metrics?.v3?.brier)).toFixed(4)),
    meanIndependentPoissonBrier: Number(mean(v3Results.map(r => r.metrics?.independentPoisson?.brier)).toFixed(4)),
    brierDiffCI: blockBootstrapCI(v3BrierDiffs)
  };

  // --- Устойчивость по времени: калибровка отдельно на первой и второй половине периода ---
  const orderedByKickoff = [...withMetrics].sort((a, b) => new Date(a.kickoff) - new Date(b.kickoff));
  const half = Math.floor(orderedByKickoff.length / 2);
  const firstHalf = orderedByKickoff.slice(0, half), secondHalf = orderedByKickoff.slice(half);
  const stability = {
    firstHalf: { n: firstHalf.length, brierDiffCI: blockBootstrapCI(firstHalf.map(r => r.productionMetrics.brier - r.v2hMetrics.brier)) },
    secondHalf: { n: secondHalf.length, brierDiffCI: blockBootstrapCI(secondHalf.map(r => r.productionMetrics.brier - r.v2hMetrics.brier)) }
  };

  const report = {
    generatedAt: new Date().toISOString(), thresholds: THRESHOLDS, decisionMetricsSource: decisionMetricsFn ? "REAL" : "NOT_LOADED",
    totals: { predictions: predictions.length, graded: rows.length, reconstructed: reconstructed.length },
    calibrationProductionVsV2H: calibration,
    calibrationStabilityOverTime: stability,
    categoryTransitionMatrix: transitionMatrix,
    v2hCounterfactualBacktest: v2hBacktest,
    productionRealBacktestOnOverlap: productionOverlapBacktest,
    v3CalibrationVsProduction: v3Calibration
  };
  fs.writeFileSync(path.join(OUT, "stage4-v2h.json"), JSON.stringify(report, null, 2));
  console.log("=== ЭТАП 4: V2H DECISION SHADOW НА РЕАЛЬНЫХ ДАННЫХ ===");
  console.log(JSON.stringify(report, null, 1));
  console.log(`\nПолный отчёт: ${path.join(OUT, "stage4-v2h.json")}`);
}

main().catch(err => { console.error(err); process.exitCode = 1; });
