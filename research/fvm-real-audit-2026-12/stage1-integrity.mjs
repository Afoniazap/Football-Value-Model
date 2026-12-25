#!/usr/bin/env node
// Этап 1 — целостность данных. Только чтение реальных журналов
// (FVM-Audit/logs). Ничего не исправляет и не меняет.

import path from "node:path";
import fs from "node:fs";
import { readJsonl, byType, fieldCoverage, mean } from "./lib.mjs";

const LOGS = process.argv[2] || "/home/user/fvm-audit/logs";
const OUT = process.argv[3] || "./out";
fs.mkdirSync(OUT, { recursive: true });

const predictions = readJsonl(path.join(LOGS, "predictions.jsonl"));
const marketBets = readJsonl(path.join(LOGS, "market-bets.jsonl"));
const dualShadow = readJsonl(path.join(LOGS, "dual-shadow.jsonl"));
const v3Shadow = readJsonl(path.join(LOGS, "v3-shadow.jsonl"));

const pByType = byType(predictions), mByType = byType(marketBets), dByType = byType(dualShadow), vByType = byType(v3Shadow);

function dupKeyCheck(events, keyFn, label) {
  const seen = new Map();
  for (const e of events) {
    const k = keyFn(e);
    seen.set(k, (seen.get(k) || 0) + 1);
  }
  const dups = [...seen.entries()].filter(([, n]) => n > 1);
  return { label, totalEvents: events.length, uniqueKeys: seen.size, duplicateKeys: dups.length, sampleDuplicates: dups.slice(0, 5) };
}

// --- 1. Дубли ---
const predictionsMissingKey = (pByType.PREDICTION || []).filter(e => !e.snapshotKey);
const dupChecks = [
  dupKeyCheck((pByType.PREDICTION || []).filter(e => e.snapshotKey), e => e.snapshotKey, "PREDICTION.snapshotKey (исключая записи без ключа)"),
  dupKeyCheck(pByType.RESULT || [], e => e.snapshotKey, "RESULT.snapshotKey"),
  dupKeyCheck(pByType.SNAPSHOT || [], e => `${e.fixtureKey}|${e.scanId}`, "SNAPSHOT.fixtureKey+scanId"),
  dupKeyCheck(pByType.SNAPSHOT_RESULT || [], e => e.fixtureKey, "SNAPSHOT_RESULT.fixtureKey"),
  dupKeyCheck(mByType.MARKET_BET_PREDICTION || [], e => e.snapshotKey, "MARKET_BET_PREDICTION.snapshotKey"),
  dupKeyCheck(mByType.MARKET_BET_RESULT || [], e => e.snapshotKey, "MARKET_BET_RESULT.snapshotKey"),
  dupKeyCheck(dByType.SHADOW_PREDICTION || [], e => e.snapshotKey, "SHADOW_PREDICTION.snapshotKey"),
  dupKeyCheck(dByType.SHADOW_RESULT || [], e => e.snapshotKey, "SHADOW_RESULT.snapshotKey"),
  dupKeyCheck(vByType.V3_PREDICTION || [], e => e.snapshotKey, "V3_PREDICTION.snapshotKey"),
  dupKeyCheck(vByType.V3_RESULT || [], e => e.snapshotKey, "V3_RESULT.snapshotKey")
];

// --- 2. Полнота истории (orphan prediction/result) ---
function orphanCheck(predEvents, resultEvents, keyField) {
  const predKeys = new Set(predEvents.map(e => e[keyField]));
  const resultKeys = new Set(resultEvents.map(e => e[keyField]));
  const orphanPredictions = [...predKeys].filter(k => !resultKeys.has(k)); // still pending, not necessarily a bug
  const orphanResults = [...resultKeys].filter(k => !predKeys.has(k)); // a RESULT with no matching PREDICTION -- potential bug
  return { predictions: predEvents.length, results: resultEvents.length, orphanPredictions: orphanPredictions.length, orphanResults: orphanResults.length, sampleOrphanResults: orphanResults.slice(0, 5) };
}
const completeness = {
  predictionResult: orphanCheck(pByType.PREDICTION || [], pByType.RESULT || [], "snapshotKey"),
  snapshotSnapshotResult: orphanCheck(pByType.SNAPSHOT || [], pByType.SNAPSHOT_RESULT || [], "fixtureKey"),
  marketBet: orphanCheck(mByType.MARKET_BET_PREDICTION || [], mByType.MARKET_BET_RESULT || [], "snapshotKey"),
  shadow: orphanCheck(dByType.SHADOW_PREDICTION || [], dByType.SHADOW_RESULT || [], "snapshotKey"),
  v3: orphanCheck(vByType.V3_PREDICTION || [], vByType.V3_RESULT || [], "snapshotKey")
};

// --- 3. Временные границы ---
function dateRange(events, field) {
  const dates = events.map(e => e[field]).filter(Boolean).map(d => new Date(d).getTime()).filter(Number.isFinite);
  if (!dates.length) return null;
  return { min: new Date(Math.min(...dates)).toISOString(), max: new Date(Math.max(...dates)).toISOString(), n: dates.length };
}
const temporalBounds = {
  predictions_createdAt: dateRange(pByType.PREDICTION || [], "createdAt"),
  results_gradedAt: dateRange(pByType.RESULT || [], "gradedAt"),
  snapshots_createdAt: dateRange(pByType.SNAPSHOT || [], "createdAt"),
  marketBets_createdAt: dateRange(mByType.MARKET_BET_PREDICTION || [], "createdAt"),
  dualShadow_createdAt: dateRange(dByType.SHADOW_PREDICTION || [], "createdAt"),
  v3_createdAt: dateRange(vByType.V3_PREDICTION || [], "createdAt")
};

// --- 4. Версии моделей ---
function versionCounts(events, fieldOrFn) {
  const accessor = typeof fieldOrFn === "function" ? fieldOrFn : (e => e[fieldOrFn]);
  const counts = {};
  for (const e of events) { const v = accessor(e) ?? "MISSING"; counts[v] = (counts[v] || 0) + 1; }
  return counts;
}
const modelVersions = {
  predictionModelVersion: versionCounts(pByType.PREDICTION || [], "modelVersion"),
  marketBetModelVersion: versionCounts(mByType.MARKET_BET_PREDICTION || [], "modelVersion"),
  shadowChallengerVersion: versionCounts((dByType.SHADOW_PREDICTION || []), e => e.models?.challenger?.version),
  shadowV2HVersion: versionCounts((dByType.SHADOW_PREDICTION || []), e => e.models?.v2h?.version),
  v3ModelVersion: versionCounts(vByType.V3_PREDICTION || [], "modelVersion"),
  snapshotSchemaVersion: versionCounts(pByType.SNAPSHOT || [], "schemaVersion")
};

// --- 5. Эволюция схемы SNAPSHOT: когда появились новые поля ---
const SNAPSHOT_FIELDS_OF_INTEREST = ["modelAgreement", "modelCoverage", "redFlags", "consensusWeights", "teamStrengthProbability"];
const snapshotFieldCoverage = {};
for (const f of SNAPSHOT_FIELDS_OF_INTEREST) snapshotFieldCoverage[f] = fieldCoverage(pByType.SNAPSHOT || [], f);
// first date each field appears
const snapshotFieldFirstSeen = {};
for (const f of SNAPSHOT_FIELDS_OF_INTEREST) {
  const withField = (pByType.SNAPSHOT || []).filter(e => e[f] !== undefined && e[f] !== null).sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
  snapshotFieldFirstSeen[f] = withField[0]?.createdAt || null;
}

// --- 6. Соответствие прогноз/результат: actual согласуется со score ---
function actualFromScore(score) {
  if (!score || !Number.isFinite(score.home) || !Number.isFinite(score.away)) return null;
  return score.home > score.away ? "home" : score.home < score.away ? "away" : "draw";
}
function actualConsistencyCheck(results) {
  let checked = 0, mismatches = [];
  for (const r of results) {
    const derived = actualFromScore(r.score);
    if (derived === null || !r.actual) continue;
    checked += 1;
    if (derived !== r.actual) mismatches.push({ snapshotKey: r.snapshotKey || r.fixtureKey, actual: r.actual, score: r.score, derived });
  }
  return { checked, mismatches: mismatches.length, sampleMismatches: mismatches.slice(0, 5) };
}
const actualConsistency = {
  predictionResult: actualConsistencyCheck(pByType.RESULT || []),
  shadowResult: actualConsistencyCheck(dByType.SHADOW_RESULT || []),
  v3Result: actualConsistencyCheck(vByType.V3_RESULT || [])
};

// --- 7. Отсутствие утечки будущих данных ---
function leakageCheck(predEvents, { createdField = "createdAt", kickoffField = "kickoff" } = {}) {
  let checked = 0, violations = [];
  for (const e of predEvents) {
    const created = e[createdField], kickoff = e[kickoffField];
    if (!created || !kickoff) continue;
    checked += 1;
    if (new Date(created).getTime() >= new Date(kickoff).getTime()) violations.push({ key: e.snapshotKey || e.fixtureKey, created, kickoff });
  }
  return { checked, violations: violations.length, sampleViolations: violations.slice(0, 5) };
}
const temporalLeakage = {
  predictionBeforeKickoff: leakageCheck(pByType.PREDICTION || []),
  snapshotBeforeKickoff: leakageCheck(pByType.SNAPSHOT || []),
  marketBetBeforeKickoff: leakageCheck(mByType.MARKET_BET_PREDICTION || []),
  shadowBeforeKickoff: leakageCheck(dByType.SHADOW_PREDICTION || [])
};
// V3-specific: trainedThrough must be < kickoff (documented leakage guard)
const v3TrainingLeakage = (() => {
  let checked = 0, violations = [];
  for (const e of vByType.V3_PREDICTION || []) {
    if (!e.trainedThrough || !e.kickoff) continue;
    checked += 1;
    if (e.trainedThrough >= new Date(e.kickoff).getTime()) violations.push({ key: e.snapshotKey, trainedThrough: e.trainedThrough, kickoff: e.kickoff });
  }
  return { checked, violations: violations.length, sampleViolations: violations.slice(0, 5) };
})();

// --- 8. Корректность settlement/ROI существующими инструментами (сверка
// внутренней арифметики, НЕ пересчёт с нуля) ---
function settlementConsistency(resultEvents, { settlementField, profitField, oddsField }) {
  let checked = 0, inconsistent = [];
  for (const r of resultEvents) {
    const settlement = r[settlementField], profit = r[profitField], odds = r[oddsField];
    if (!settlement || !Number.isFinite(profit)) continue;
    checked += 1;
    let expected = null;
    if (settlement === "WIN" && Number.isFinite(odds)) expected = odds - 1;
    else if (settlement === "LOSS") expected = -1;
    else if (settlement === "PUSH" || settlement === "VOID") expected = 0;
    if (expected !== null && Math.abs(expected - profit) > 0.01) inconsistent.push({ key: r.snapshotKey || r.fixtureKey, settlement, profit, odds, expected });
  }
  return { checked, inconsistent: inconsistent.length, sampleInconsistent: inconsistent.slice(0, 5) };
}
const settlementAudit = {
  marketBets: settlementConsistency(mByType.MARKET_BET_RESULT || [], { settlementField: "settlement", profitField: "unitProfit", oddsField: null }),
  snapshotResults: settlementConsistency(pByType.SNAPSHOT_RESULT || [], { settlementField: "settlement", profitField: "profitLossUnits", oddsField: "odds" })
};
// market-bets doesn't carry odds on the RESULT event -- cross-reference against the matching PREDICTION's odds
(() => {
  const predByKey = new Map((mByType.MARKET_BET_PREDICTION || []).map(e => [e.snapshotKey, e]));
  let checked = 0, inconsistent = [];
  for (const r of mByType.MARKET_BET_RESULT || []) {
    const pred = predByKey.get(r.snapshotKey);
    if (!pred || !Number.isFinite(pred.odds) || !r.settlement || !Number.isFinite(r.unitProfit)) continue;
    checked += 1;
    let expected = r.settlement === "WIN" ? pred.odds - 1 : r.settlement === "LOSS" ? -1 : r.settlement === "PUSH" || r.settlement === "VOID" ? 0 : null;
    if (expected !== null && Math.abs(expected - r.unitProfit) > 0.01) inconsistent.push({ key: r.snapshotKey, settlement: r.settlement, unitProfit: r.unitProfit, odds: pred.odds, expected });
  }
  settlementAudit.marketBets = { checked, inconsistent: inconsistent.length, sampleInconsistent: inconsistent.slice(0, 5) };
})();

const report = {
  generatedAt: new Date().toISOString(),
  recordCounts: { predictions: predictions.length, marketBets: marketBets.length, dualShadow: dualShadow.length, v3Shadow: v3Shadow.length },
  note: "Количество строк журнала НЕ равно количеству уникальных ставок -- см. recordCounts по типам события ниже и completeness.",
  eventTypeCounts: { predictions: Object.fromEntries(Object.entries(pByType).map(([k, v]) => [k, v.length])), marketBets: Object.fromEntries(Object.entries(mByType).map(([k, v]) => [k, v.length])), dualShadow: Object.fromEntries(Object.entries(dByType).map(([k, v]) => [k, v.length])), v3Shadow: Object.fromEntries(Object.entries(vByType).map(([k, v]) => [k, v.length])) },
  duplicates: dupChecks,
  predictionsMissingSnapshotKey: { count: predictionsMissingKey.length, note: "Бутстрап-артефакт: первые 2 записи системы (2026-08-27, schemaVersion 1), до того как в PREDICTION добавили snapshotKey/modelVersion. Безобидно, 2 из 6647 строк.", sample: predictionsMissingKey },
  completeness,
  temporalBounds,
  modelVersions,
  snapshotSchemaEvolution: { fieldCoverage: snapshotFieldCoverage, firstSeenDate: snapshotFieldFirstSeen },
  actualVsScoreConsistency: actualConsistency,
  temporalLeakage,
  v3TrainingLeakage,
  settlementAudit
};

fs.writeFileSync(path.join(OUT, "stage1-integrity.json"), JSON.stringify(report, null, 2));
console.log("=== ЭТАП 1: ЦЕЛОСТНОСТЬ ДАННЫХ ===");
console.log(JSON.stringify({ recordCounts: report.recordCounts, eventTypeCounts: report.eventTypeCounts }, null, 2));
console.log("--- дубли (ожидается 0 у всех) ---");
console.log(dupChecks.map(d => `${d.label}: ${d.duplicateKeys} дублей из ${d.uniqueKeys} уникальных ключей`).join("\n"));
console.log("--- полнота ---");
console.log(JSON.stringify(completeness, null, 1));
console.log("--- временные границы ---");
console.log(JSON.stringify(temporalBounds, null, 1));
console.log("--- эволюция схемы SNAPSHOT ---");
console.log(JSON.stringify(snapshotFieldCoverage, null, 1));
console.log("--- согласованность actual/score ---");
console.log(JSON.stringify(actualConsistency, null, 1));
console.log("--- утечка будущих данных ---");
console.log(JSON.stringify(temporalLeakage, null, 1));
console.log(JSON.stringify(v3TrainingLeakage, null, 1));
console.log("--- согласованность settlement ---");
console.log(JSON.stringify(settlementAudit, null, 1));
console.log(`\nПолный отчёт: ${path.join(OUT, "stage1-integrity.json")}`);
