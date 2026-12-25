#!/usr/bin/env node
// Этап 2 -- рыночный эталон (no-vig букмекерские вероятности) против
// Production/V2H/Challenger (из dual-shadow.jsonl, где он уже есть на
// каждом SHADOW_RESULT) и V3 (через join по fixtureKey с тем же
// маркет-бенчмарком). Metrics Brier/LogLoss для Production/Challenger/
// V2H/V3 -- уже посчитанные реальные значения (metrics.*), не
// пересчитываются; Market считается заново из marketBenchmark.closingNoVig,
// т.к. в логах нет готового market-Brier.

import path from "node:path";
import fs from "node:fs";
import { readJsonl, mean, blockBootstrapCI, drawdownAndStreak } from "../fvm-real-audit-2026-12/lib.mjs";

const LOGS = process.argv[2] || "/home/user/fvm-audit/logs";
const OUT = process.argv[3] || "./out";
fs.mkdirSync(OUT, { recursive: true });
const SIDES = ["home", "draw", "away"];

function brier(p, actual) { return SIDES.reduce((s, k) => s + (p[k] - (k === actual ? 1 : 0)) ** 2, 0); }
function logLoss(p, actual) { return -Math.log(Math.max(1e-9, p[actual])); }
function topPick(p) { const vals = SIDES.map(s => p[s]); return SIDES[vals.indexOf(Math.max(...vals))]; }

const dualShadow = readJsonl(path.join(LOGS, "dual-shadow.jsonl"));
const v3Shadow = readJsonl(path.join(LOGS, "v3-shadow.jsonl"));
const shadowResults = dualShadow.filter(e => e.type === "SHADOW_RESULT").filter(r => r.marketBenchmark?.closingNoVig);
const v3Results = v3Shadow.filter(e => e.type === "V3_RESULT");
const v3Predictions = new Map(v3Shadow.filter(e => e.type === "V3_PREDICTION").map(p => [p.snapshotKey, p]));

function fixtureKeyOf(snapshotKey) { return snapshotKey.replace(/\|(dual-shadow-v1|v3-shadow-v1)$/, ""); }
const shadowByFixtureKey = new Map(shadowResults.map(r => [fixtureKeyOf(r.snapshotKey), r]));

// --- Калибровка: Market vs Production vs Challenger vs V2H (dual-shadow, n=1216) ---
const rows = shadowResults.map(r => {
  const market = r.marketBenchmark.closingNoVig;
  return { snapshotKey: r.snapshotKey, actual: r.actual, market, marketBrier: brier(market, r.actual), marketLogLoss: logLoss(market, r.actual), marketTopPick: topPick(market), metrics: r.metrics, productionCategory: r.productionCategory };
}).filter(r => r.metrics?.production && r.metrics?.v2h && r.metrics?.challenger);

function summarizeModel(rows, field) {
  const briers = rows.map(r => field === "market" ? r.marketBrier : r.metrics[field].brier);
  const logLosses = rows.map(r => field === "market" ? r.marketLogLoss : r.metrics[field].logLoss);
  const topCorrect = field === "market" ? rows.filter(r => r.marketTopPick === r.actual).length : rows.filter(r => r.metrics[field].topPickCorrect).length;
  return { n: rows.length, meanBrier: Number(mean(briers).toFixed(4)), meanLogLoss: Number(mean(logLosses).toFixed(4)), topPickAccuracy: Number((topCorrect / rows.length).toFixed(4)) };
}
const calibration = { market: summarizeModel(rows, "market"), production: summarizeModel(rows, "production"), challenger: summarizeModel(rows, "challenger"), v2h: summarizeModel(rows, "v2h") };

// diffs vs market (positive = model worse than market, i.e. market is better)
function diffVsMarket(rows, field) { return rows.map(r => (field === "market" ? r.marketBrier : r.metrics[field].brier) - r.marketBrier); }
calibration.productionMinusMarketBrierCI = blockBootstrapCI(diffVsMarket(rows, "production"));
calibration.challengerMinusMarketBrierCI = blockBootstrapCI(diffVsMarket(rows, "challenger"));
calibration.v2hMinusMarketBrierCI = blockBootstrapCI(diffVsMarket(rows, "v2h"));

// --- V3 vs Market (join v3-shadow with dual-shadow's market benchmark on the same real fixture) ---
const v3Rows = [];
for (const r of v3Results) {
  const fk = fixtureKeyOf(r.snapshotKey);
  const bench = shadowByFixtureKey.get(fk);
  if (!bench || !r.metrics?.v3 || !r.metrics?.production) continue;
  const market = bench.marketBenchmark.closingNoVig;
  v3Rows.push({ snapshotKey: r.snapshotKey, actual: r.actual, marketBrier: brier(market, r.actual), marketLogLoss: logLoss(market, r.actual), marketTopPick: topPick(market), metrics: r.metrics });
}
const v3Calibration = {
  n: v3Rows.length,
  market: { meanBrier: Number(mean(v3Rows.map(r => r.marketBrier)).toFixed(4)), meanLogLoss: Number(mean(v3Rows.map(r => r.marketLogLoss)).toFixed(4)), topPickAccuracy: Number((v3Rows.filter(r => r.marketTopPick === r.actual).length / v3Rows.length).toFixed(4)) },
  v3: { meanBrier: Number(mean(v3Rows.map(r => r.metrics.v3.brier)).toFixed(4)), meanLogLoss: Number(mean(v3Rows.map(r => r.metrics.v3.logLoss)).toFixed(4)) },
  productionOnSameSubset: { meanBrier: Number(mean(v3Rows.map(r => r.metrics.production.brier)).toFixed(4)), meanLogLoss: Number(mean(v3Rows.map(r => r.metrics.production.logLoss)).toFixed(4)) },
  v3MinusMarketBrierCI: blockBootstrapCI(v3Rows.map(r => r.metrics.v3.brier - r.marketBrier)),
  productionMinusMarketBrierCI: blockBootstrapCI(v3Rows.map(r => r.metrics.production.brier - r.marketBrier))
};

// --- Контрфактуальный flat-stake ROI: поставить на топ-пик каждой модели по закрывающим коэффициентам (лучшее доступное приближение -- odds по топ-пику берём из 1X2 закрывающих odds, пересчитанных из noVig и той же маржи, что и в исходных odds; для надёжности используем ИСХОДНЫЕ закрывающие коэффициенты, а не noVig, т.к. ставить можно только по реальной цене) ---
const benchmarksByKey = new Map(dualShadow.filter(e => e.type === "SHADOW_MARKET_BENCHMARK").map(b => [b.snapshotKey, b]));
function flatROIBacktest(rows, pickFn) {
  const bets = [];
  for (const r of rows) {
    const bench = benchmarksByKey.get(r.snapshotKey);
    if (!bench?.closingCandidate?.odds) continue;
    const pick = pickFn(r);
    const odds = bench.closingCandidate.odds[pick];
    if (!Number.isFinite(odds)) continue;
    bets.push({ profit: pick === r.actual ? odds - 1 : -1, snapshotKey: r.snapshotKey });
  }
  const profits = bets.map(b => b.profit);
  const dd = drawdownAndStreak(profits);
  return { n: bets.length, netProfitUnits: Number(profits.reduce((a, b) => a + b, 0).toFixed(2)), roi: profits.length ? Number((profits.reduce((a, b) => a + b, 0) / profits.length).toFixed(4)) : null, maxDrawdownUnits: Number(dd.maxDrawdownUnits.toFixed(2)), maxLosingStreak: dd.maxLosingStreak };
}
// production/challenger/v2h top-pick needs raw probabilities, not just metrics -- join from SHADOW_PREDICTION
const predictionsByKey = new Map(dualShadow.filter(e => e.type === "SHADOW_PREDICTION").map(p => [p.snapshotKey, p]));
function topPickFromModel(snapshotKey, model) { const p = predictionsByKey.get(snapshotKey)?.models?.[model]?.probability; return p ? topPick(p) : null; }
const roiComparison = {
  note: "Контрфактуально: поставить 1u на топ-пик каждой модели по реальным закрывающим коэффициентам на ВСЕХ матчах (не только VALUE/NEAR) -- это ОЦЕНКА информативности топ-пика каждой модели, не реальная торговая стратегия (в реальности ставки ограничены категориями VALUE/NEAR и другими риск-гейтами).",
  market: flatROIBacktest(rows, r => r.marketTopPick),
  production: flatROIBacktest(rows, r => topPickFromModel(r.snapshotKey, "production")),
  challenger: flatROIBacktest(rows, r => topPickFromModel(r.snapshotKey, "challenger")),
  v2h: flatROIBacktest(rows, r => topPickFromModel(r.snapshotKey, "v2h"))
};

const report = { generatedAt: new Date().toISOString(), calibrationDualShadow: calibration, calibrationV3: v3Calibration, flatTopPickROIComparison: roiComparison };
fs.writeFileSync(path.join(OUT, "stage2-market-baseline.json"), JSON.stringify(report, null, 2));
console.log("=== ЭТАП 2: РЫНОЧНЫЙ ЭТАЛОН ===");
console.log(JSON.stringify(report, null, 1));
