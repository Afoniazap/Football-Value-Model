#!/usr/bin/env node
// Этап 3 — зависимость реальной доходности от FDS/Edge/EV/Confidence/
// DataQuality/ModelAgreement/ModelCoverage/коэффициентов/рынка/лиги.
// Источник — те же реальные расчитанные ставки market-bets.jsonl, что и в
// Этапе 2 (join по snapshotKey), плюс обогащение ModelAgreement/
// ModelCoverage из predictions.jsonl SNAPSHOT там, где это возможно
// (SNAPSHOT-логирование началось позже части истории -- покрытие ниже 100%,
// об этом сказано явно, не домысливается).

import path from "node:path";
import fs from "node:fs";
import { readJsonl, mean } from "./lib.mjs";

const LOGS = process.argv[2] || "/home/user/fvm-audit/logs";
const OUT = process.argv[3] || "./out";
fs.mkdirSync(OUT, { recursive: true });

const marketBets = readJsonl(path.join(LOGS, "market-bets.jsonl"));
const predictionHistory = readJsonl(path.join(LOGS, "predictions.jsonl"));

const predEvents = marketBets.filter(e => e.type === "MARKET_BET_PREDICTION");
const resultEvents = marketBets.filter(e => e.type === "MARKET_BET_RESULT");
const resultByKey = new Map(resultEvents.map(e => [e.snapshotKey, e]));
const snapshots = predictionHistory.filter(e => e.type === "SNAPSHOT");
const snapByFixtureKey = new Map();
for (const s of snapshots) { if (!snapByFixtureKey.has(s.fixtureKey)) snapByFixtureKey.set(s.fixtureKey, []); snapByFixtureKey.get(s.fixtureKey).push(s); }

function fixtureKeyOf(bet) { return `${String(bet.kickoff).slice(0, 16)}|${bet.home.toLowerCase()}|${bet.away.toLowerCase()}`; }

let enrichedHit = 0;
const rows = predEvents.map(p => {
  const result = resultByKey.get(p.snapshotKey);
  if (!result) return null;
  const fk = fixtureKeyOf(p);
  const candidateSnaps = snapByFixtureKey.get(fk) || [];
  // latest snapshot strictly before kickoff with modelAgreement present (temporal-safe, matches the betting candidate's own context)
  const enrich = candidateSnaps
    .filter(s => new Date(s.createdAt) < new Date(p.kickoff) && s.modelAgreement != null)
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))[0] || null;
  if (enrich) enrichedHit += 1;
  return {
    ...p, settlement: result.settlement, unitProfit: result.unitProfit,
    modelAgreement: enrich?.modelAgreement ?? null, modelCoverage: enrich?.modelCoverage ?? null,
    league: p.competitionCode || p.competition || "UNKNOWN"
  };
}).filter(Boolean);

console.log(`Расчитанных ставок: ${rows.length}. Обогащено ModelAgreement/ModelCoverage: ${enrichedHit} (${(enrichedHit / rows.length * 100).toFixed(1)}%) -- SNAPSHOT-логирование началось позже части истории, остальное честно помечено null, не угадано.`);

function bucketSummary(rows, bucketFn, order) {
  const groups = {};
  for (const r of rows) { const b = bucketFn(r); if (b === null) continue; (groups[b] ||= []).push(r); }
  const result = {};
  const keys = order || Object.keys(groups);
  for (const k of keys) {
    const g = groups[k] || [];
    const n = g.length;
    if (!n) { result[k] = { n: 0 }; continue; }
    const wins = g.filter(r => r.settlement === "WIN").length;
    const profit = g.reduce((s, r) => s + (Number.isFinite(r.unitProfit) ? r.unitProfit : 0), 0);
    result[k] = { n, wins, winRate: Number((wins / n).toFixed(3)), netProfitUnits: Number(profit.toFixed(2)), roi: Number((profit / n).toFixed(4)), insufficientSample: n < 10 };
  }
  return result;
}

const report = { generatedAt: new Date().toISOString(), totalGradedBets: rows.length, modelAgreementCoverage: { enriched: enrichedHit, total: rows.length } };

// --- FDS, запрошенные диапазоны ---
report.byFDS = bucketSummary(rows, r => !Number.isFinite(r.fds) ? null : r.fds < 50 ? "<50" : r.fds < 60 ? "50-59" : r.fds < 70 ? "60-69" : r.fds < 80 ? "70-79" : "80-100", ["<50", "50-59", "60-69", "70-79", "80-100"]);

// --- Edge, Ev, Confidence, DataQuality -- квартили по фактическому распределению (не произвольные круглые числа) ---
function quartileBands(rows, field) {
  const values = rows.map(r => r[field]).filter(Number.isFinite).sort((a, b) => a - b);
  if (values.length < 8) return null;
  const q = p => values[Math.floor(p * (values.length - 1))];
  const b1 = q(0.25), b2 = q(0.5), b3 = q(0.75);
  return { edges: [b1, b2, b3], bucketFn: r => !Number.isFinite(r[field]) ? null : r[field] <= b1 ? `Q1 (<=${b1.toFixed(1)})` : r[field] <= b2 ? `Q2 (<=${b2.toFixed(1)})` : r[field] <= b3 ? `Q3 (<=${b3.toFixed(1)})` : `Q4 (>${b3.toFixed(1)})` };
}
for (const field of ["edge", "ev", "confidence", "dataQuality"]) {
  const qb = quartileBands(rows, field);
  report[`by_${field}`] = qb ? bucketSummary(rows, qb.bucketFn, [`Q1 (<=${qb.edges[0].toFixed(1)})`, `Q2 (<=${qb.edges[1].toFixed(1)})`, `Q3 (<=${qb.edges[2].toFixed(1)})`, `Q4 (>${qb.edges[2].toFixed(1)})`]) : { note: "недостаточно данных для квартилей" };
}

// --- ModelAgreement (только там, где обогащено) ---
report.byModelAgreement = bucketSummary(rows.filter(r => r.modelAgreement != null), r => r.modelAgreement < 60 ? "<60" : r.modelAgreement < 75 ? "60-74" : r.modelAgreement < 90 ? "75-89" : "90-100", ["<60", "60-74", "75-89", "90-100"]);
report.byModelAgreement.note = `Только на подвыборке с обогащением (${enrichedHit} из ${rows.length}).`;

// --- ModelCoverage (1 модель / 2 модели) ---
report.byModelCoverage = bucketSummary(rows.filter(r => r.modelCoverage != null), r => String(r.modelCoverage));
report.byModelCoverage.note = `Только на подвыборке с обогащением.`;

// --- Диапазон коэффициентов ---
report.byOddsRange = bucketSummary(rows, r => !Number.isFinite(r.odds) ? null : r.odds < 1.5 ? "<1.5" : r.odds < 2 ? "1.5-1.99" : r.odds < 3 ? "2-2.99" : r.odds < 5 ? "3-4.99" : r.odds < 10 ? "5-9.99" : ">=10", ["<1.5", "1.5-1.99", "2-2.99", "3-4.99", "5-9.99", ">=10"]);

// --- Тип рынка ---
report.byMarket = bucketSummary(rows, r => r.market || "UNKNOWN");

// --- Чемпионат ---
report.byLeague = bucketSummary(rows, r => r.league);

// --- Какие прибыльные/убыточные сигналы исключает/предотвращает каждый порог FDS ---
const FDS_THRESHOLDS = [50, 60, 70, 80];
report.fdsThresholdImpact = {};
for (const t of FDS_THRESHOLDS) {
  const excluded = rows.filter(r => Number.isFinite(r.fds) && r.fds < t);
  const kept = rows.filter(r => Number.isFinite(r.fds) && r.fds >= t);
  const excludedWins = excluded.filter(r => r.settlement === "WIN");
  const excludedLosses = excluded.filter(r => r.settlement === "LOSS");
  report.fdsThresholdImpact[`FDS>=${t}`] = {
    wouldExcludeN: excluded.length,
    wouldExcludeProfitableSignals: excludedWins.length, excludedProfitableUnits: Number(excludedWins.reduce((s, r) => s + r.unitProfit, 0).toFixed(2)),
    wouldPreventLosingSignals: excludedLosses.length, preventedLossUnits: Number(Math.abs(excludedLosses.reduce((s, r) => s + r.unitProfit, 0)).toFixed(2)),
    keptN: kept.length, keptNetProfit: Number(kept.reduce((s, r) => s + (Number.isFinite(r.unitProfit) ? r.unitProfit : 0), 0).toFixed(2)), keptRoi: kept.length ? Number((kept.reduce((s, r) => s + (Number.isFinite(r.unitProfit) ? r.unitProfit : 0), 0) / kept.length).toFixed(4)) : null
  };
}

// --- Split-period проверка: выбрать "лучший" порог на первых ~70% по времени, проверить на оставшихся ~30% БЕЗ повторного подбора ---
const orderedByKickoff = [...rows].sort((a, b) => new Date(a.kickoff) - new Date(b.kickoff));
const splitIdx = Math.floor(orderedByKickoff.length * 0.7);
const trainSet = orderedByKickoff.slice(0, splitIdx), holdoutSet = orderedByKickoff.slice(splitIdx);
function roiAtThreshold(set, t) { const kept = set.filter(r => Number.isFinite(r.fds) && r.fds >= t); return kept.length ? { n: kept.length, roi: kept.reduce((s, r) => s + r.unitProfit, 0) / kept.length } : { n: 0, roi: null }; }
const trainResults = FDS_THRESHOLDS.map(t => ({ t, ...roiAtThreshold(trainSet, t) }));
const bestOnTrain = trainResults.filter(r => r.roi !== null).sort((a, b) => b.roi - a.roi)[0];
report.splitPeriodValidation = {
  note: "Порог выбирается ТОЛЬКО по train (первые 70% по времени), затем проверяется на holdout (последние 30%) БЕЗ повторного подбора. Полный список всех порогов на train и holdout приводится -- не только 'выигравший'.",
  trainN: trainSet.length, holdoutN: holdoutSet.length,
  trainByThreshold: trainResults,
  bestThresholdOnTrain: bestOnTrain ? bestOnTrain.t : null,
  holdoutResultForTrainWinner: bestOnTrain ? { t: bestOnTrain.t, ...roiAtThreshold(holdoutSet, bestOnTrain.t) } : null,
  holdoutByAllThresholds: FDS_THRESHOLDS.map(t => ({ t, ...roiAtThreshold(holdoutSet, t) }))
};

fs.writeFileSync(path.join(OUT, "stage3-filters.json"), JSON.stringify(report, null, 2));
console.log("=== ЭТАП 3: ЭФФЕКТИВНОСТЬ ФИЛЬТРОВ ===");
for (const key of ["byFDS", "by_edge", "by_ev", "by_confidence", "by_dataQuality", "byModelAgreement", "byModelCoverage", "byOddsRange", "byMarket", "byLeague"]) {
  console.log(`\n--- ${key} ---`);
  console.log(JSON.stringify(report[key], null, 1));
}
console.log("\n--- Влияние порога FDS (что исключает / что предотвращает) ---");
console.log(JSON.stringify(report.fdsThresholdImpact, null, 1));
console.log("\n--- Проверка на независимом (holdout) периоде ---");
console.log(JSON.stringify(report.splitPeriodValidation, null, 1));
console.log(`\nПолный отчёт: ${path.join(OUT, "stage3-filters.json")}`);
