#!/usr/bin/env node
// Углублённая проверка V2H Top Pick (безусловная стратегия "поставить на
// топ-пик V2H по реальным закрывающим коэффициентам", ROI +3.8%, n=1175
// из прошлого аудита). Проверяются: доступность коэффициентов,
// устойчивость по скользящим периодам, CI, просадка, чувствительность к
// отдельным крупным выигрышам.

import path from "node:path";
import fs from "node:fs";
import { readJsonl, mean, blockBootstrapCI, drawdownAndStreak } from "../fvm-real-audit-2026-12/lib.mjs";

const LOGS = process.argv[2] || "/home/user/fvm-audit/logs";
const OUT = process.argv[3] || "./out";
fs.mkdirSync(OUT, { recursive: true });
const SIDES = ["home", "draw", "away"];
function topPick(p) { const v = SIDES.map(s => p[s]); return SIDES[v.indexOf(Math.max(...v))]; }

const dualShadow = readJsonl(path.join(LOGS, "dual-shadow.jsonl"));
const predictionsByKey = new Map(dualShadow.filter(e => e.type === "SHADOW_PREDICTION").map(p => [p.snapshotKey, p]));
const benchmarksByKey = new Map(dualShadow.filter(e => e.type === "SHADOW_MARKET_BENCHMARK").map(b => [b.snapshotKey, b]));
const shadowResults = dualShadow.filter(e => e.type === "SHADOW_RESULT").filter(r => r.marketBenchmark?.closingNoVig);

const bets = [];
let missingOdds = 0, missingV2h = 0;
for (const r of shadowResults) {
  const pred = predictionsByKey.get(r.snapshotKey);
  if (!pred?.models?.v2h?.probability) { missingV2h++; continue; }
  const bench = benchmarksByKey.get(r.snapshotKey);
  const pick = topPick(pred.models.v2h.probability);
  const odds = bench?.closingCandidate?.odds?.[pick];
  if (!Number.isFinite(odds)) { missingOdds++; continue; }
  bets.push({ snapshotKey: r.snapshotKey, kickoff: pred.kickoff, competitionCode: pred.competitionCode, pick, odds, oddsSource: bench.closingCandidate.source, profit: pick === r.actual ? odds - 1 : -1 });
}
bets.sort((a, b) => new Date(a.kickoff) - new Date(b.kickoff));

const report = { generatedAt: new Date().toISOString() };
report.oddsAvailability = { totalShadowResults: shadowResults.length, missingV2hProbability: missingV2h, missingClosingOdds: missingOdds, usableBets: bets.length, oddsSourceDistribution: Object.fromEntries(Object.entries(bets.reduce((acc, b) => { acc[b.oddsSource] = (acc[b.oddsSource] || 0) + 1; return acc; }, {}))) };

const profits = bets.map(b => b.profit);
report.overall = { n: profits.length, netProfitUnits: Number(profits.reduce((a, b) => a + b, 0).toFixed(2)), roi: Number((profits.reduce((a, b) => a + b, 0) / profits.length).toFixed(4)) };
report.overall.roiCI95 = blockBootstrapCI(profits, { blockSize: 15 });
report.overall.drawdownAndStreak = drawdownAndStreak(profits);

// --- Устойчивость: скользящие окна по 100 ставок (не только 2 половины) ---
const WINDOW = 100;
const rolling = [];
for (let i = 0; i + WINDOW <= profits.length; i += 50) {
  const windowProfits = profits.slice(i, i + WINDOW);
  rolling.push({ startIdx: i, endIdx: i + WINDOW, startDate: bets[i].kickoff, endDate: bets[i + WINDOW - 1].kickoff, roi: Number((windowProfits.reduce((a, b) => a + b, 0) / WINDOW).toFixed(4)) });
}
report.rollingWindowROI = rolling;
report.rollingWindowSummary = { windowsPositive: rolling.filter(w => w.roi > 0).length, windowsNegative: rolling.filter(w => w.roi < 0).length, totalWindows: rolling.length, roiRange: { min: Number(Math.min(...rolling.map(w => w.roi)).toFixed(4)), max: Number(Math.max(...rolling.map(w => w.roi)).toFixed(4)) } };

// --- Хронологические фолды (walk-forward style, 5 последовательных частей) ---
const FOLDS = 5, foldSize = Math.ceil(profits.length / FOLDS);
report.chronologicalFolds = Array.from({ length: FOLDS }, (_, i) => {
  const slice = profits.slice(i * foldSize, (i + 1) * foldSize);
  return { fold: i + 1, n: slice.length, roi: slice.length ? Number((slice.reduce((a, b) => a + b, 0) / slice.length).toFixed(4)) : null, netProfit: Number(slice.reduce((a, b) => a + b, 0).toFixed(2)) };
});

// --- Чувствительность к отдельным крупным выигрышам: убрать top-K по profit и пересчитать ---
const sortedByProfitDesc = [...bets].sort((a, b) => b.profit - a.profit);
report.sensitivityToTopWins = [1, 3, 5, 10].map(k => {
  const excludeKeys = new Set(sortedByProfitDesc.slice(0, k).map(b => b.snapshotKey));
  const remaining = bets.filter(b => !excludeKeys.has(b.snapshotKey)).map(b => b.profit);
  return { excludedTopWins: k, excludedProfitSum: Number(sortedByProfitDesc.slice(0, k).reduce((s, b) => s + b.profit, 0).toFixed(2)), remainingN: remaining.length, remainingNetProfit: Number(remaining.reduce((a, b) => a + b, 0).toFixed(2)), remainingRoi: Number((remaining.reduce((a, b) => a + b, 0) / remaining.length).toFixed(4)) };
});
report.topWinsDetail = sortedByProfitDesc.slice(0, 10).map(b => ({ snapshotKey: b.snapshotKey, pick: b.pick, odds: b.odds, profit: Number(b.profit.toFixed(2)) }));

fs.writeFileSync(path.join(OUT, "v2h-top-pick-deep-dive.json"), JSON.stringify(report, null, 2));
console.log("=== V2H TOP PICK: УГЛУБЛЁННАЯ ПРОВЕРКА ===");
console.log(JSON.stringify(report, null, 1));
