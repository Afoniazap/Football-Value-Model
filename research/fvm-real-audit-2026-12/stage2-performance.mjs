#!/usr/bin/env node
// Этап 2 — фактическая эффективность FVM: VALUE и NEAR отдельно, по
// периодам (3/7/14/30 дней и вся история), на реальных рассчитанных
// ставках (data/statistics/market-bets.jsonl) — это и есть "существующий
// инструмент" settlement/ROI (settleMarket/profitForSettlement), ничего не
// пересчитывается заново, только агрегируется.

import path from "node:path";
import fs from "node:fs";
import { readJsonl, mean, blockBootstrapCI, drawdownAndStreak } from "./lib.mjs";

const LOGS = process.argv[2] || "/home/user/fvm-audit/logs";
const OUT = process.argv[3] || "./out";
fs.mkdirSync(OUT, { recursive: true });

const marketBets = readJsonl(path.join(LOGS, "market-bets.jsonl"));
const predictionHistory = readJsonl(path.join(LOGS, "predictions.jsonl"));

const predEvents = marketBets.filter(e => e.type === "MARKET_BET_PREDICTION");
const resultEvents = marketBets.filter(e => e.type === "MARKET_BET_RESULT");
const resultByKey = new Map(resultEvents.map(e => [e.snapshotKey, e]));

// join: one row per graded bet (ungraded/pending excluded from performance stats, reported separately)
const joined = predEvents.map(p => ({ prediction: p, result: resultByKey.get(p.snapshotKey) || null }))
  .filter(j => j.result);
const pending = predEvents.length - joined.length;

function outcomeIndicator(settlement) {
  if (settlement === "WIN") return 1;
  if (settlement === "LOSS") return 0;
  if (settlement === "HALF_LOSS") return 0.5; // treat as half-outcome for calibration purposes only
  return null; // PUSH/VOID -- excluded from calibration, included in count/ROI separately
}

function summarizePeriod(rows) {
  const n = rows.length;
  if (!n) return { n: 0 };
  const wins = rows.filter(r => r.result.settlement === "WIN").length;
  const losses = rows.filter(r => r.result.settlement === "LOSS").length;
  const pushes = rows.filter(r => r.result.settlement === "PUSH" || r.result.settlement === "VOID").length;
  const halfLosses = rows.filter(r => r.result.settlement === "HALF_LOSS").length;
  const halfWins = rows.filter(r => r.result.settlement === "HALF_WIN").length;
  const profits = rows.map(r => r.result.unitProfit).filter(Number.isFinite);
  const netProfit = profits.reduce((a, b) => a + b, 0);
  const roi = profits.length ? netProfit / profits.length : null;
  const avgOdds = mean(rows.map(r => r.prediction.odds));
  const expectedRoi = mean(rows.map(r => Number.isFinite(r.prediction.modelProbability) && Number.isFinite(r.prediction.odds) ? r.prediction.modelProbability * r.prediction.odds - 1 : null));
  // calibration: modelProbability (prob. of THIS selection) vs realized WIN/LOSS (binary, excludes PUSH/HALF_*)
  const calibRows = rows
    .map(r => ({ p: r.prediction.modelProbability, outcome: outcomeIndicator(r.result.settlement) }))
    .filter(r => Number.isFinite(r.p) && r.outcome !== null && (r.outcome === 0 || r.outcome === 1));
  const brier = calibRows.length ? mean(calibRows.map(r => (r.p - r.outcome) ** 2)) : null;
  const meanStated = calibRows.length ? mean(calibRows.map(r => r.p)) : null;
  const realizedHitRate = calibRows.length ? mean(calibRows.map(r => r.outcome)) : null;
  // ordered by kickoff for drawdown/streak
  const ordered = [...rows].sort((a, b) => new Date(a.prediction.kickoff) - new Date(b.prediction.kickoff));
  const dd = drawdownAndStreak(ordered.map(r => r.result.unitProfit).filter(Number.isFinite));
  const diffCI = blockBootstrapCI(ordered.map(r => r.result.unitProfit).filter(Number.isFinite), { blockSize: Math.max(2, Math.min(10, Math.floor(n / 3))) });
  return {
    n, wins, losses, pushes, halfLosses, halfWins,
    netProfitUnits: Number(netProfit.toFixed(3)), roi: roi !== null ? Number(roi.toFixed(4)) : null,
    avgOdds: avgOdds !== null ? Number(avgOdds.toFixed(3)) : null,
    expectedRoi: expectedRoi !== null ? Number(expectedRoi.toFixed(4)) : null,
    calibration: calibRows.length ? { n: calibRows.length, brier: Number(brier.toFixed(4)), meanStatedProbability: Number(meanStated.toFixed(4)), realizedHitRate: Number(realizedHitRate.toFixed(4)), overconfidenceGapPP: Number(((meanStated - realizedHitRate) * 100).toFixed(1)) } : null,
    maxDrawdownUnits: Number(dd.maxDrawdownUnits.toFixed(3)), maxLosingStreak: dd.maxLosingStreak,
    netProfitCI95: diffCI.ci ? { lower: Number(diffCI.ci.lower.toFixed(3)), upper: Number(diffCI.ci.upper.toFixed(3)), excludesZero: diffCI.excludesZero } : { note: diffCI.note }
  };
}

const now = new Date(Math.max(...joined.map(j => new Date(j.result.gradedAt).getTime())));
const periods = [["last_3d", 3], ["last_7d", 7], ["last_14d", 14], ["last_30d", 30], ["all_history", null]];
const categories = ["VALUE", "NEAR", "ALL"];

const report = { generatedAt: new Date().toISOString(), referenceNow: now.toISOString(), note: "referenceNow = дата последней доступной расчитанной ставки (gradedAt), не текущая дата сессии -- периоды отсчитываются от последних реальных данных, а не произвольно.", pendingUngraded: pending, byPeriodAndCategory: {} };

for (const [periodName, days] of periods) {
  report.byPeriodAndCategory[periodName] = {};
  for (const cat of categories) {
    const rows = joined.filter(j => {
      if (cat !== "ALL" && j.prediction.category !== cat) return false;
      if (days === null) return true;
      const d = (now.getTime() - new Date(j.result.gradedAt).getTime()) / 86400000;
      return d >= 0 && d <= days;
    });
    report.byPeriodAndCategory[periodName][cat] = summarizePeriod(rows);
  }
}

// --- First Seen vs Last Pre-Match Snapshot (predictions.jsonl SNAPSHOT/SNAPSHOT_RESULT) ---
const snapshots = predictionHistory.filter(e => e.type === "SNAPSHOT");
const snapshotResults = predictionHistory.filter(e => e.type === "SNAPSHOT_RESULT");
const srByKey = new Map(snapshotResults.map(e => [e.fixtureKey, e]));
const byFixture = new Map();
for (const s of snapshots) { (byFixture.get(s.fixtureKey) || byFixture.set(s.fixtureKey, []).get(s.fixtureKey)).push(s); }

function settleRow(snapshot, resultEvent) {
  if (!resultEvent) return null;
  return { category: snapshot.category, market: snapshot.market, selection: snapshot.selection, odds: snapshot.odds, modelProbability: snapshot.modelProbability, settlement: resultEvent.settlement, unitProfit: resultEvent.profitLossUnits, kickoff: snapshot.kickoff };
}
const firstSeenRows = [], lastPreMatchRows = [];
for (const [fixtureKey, snaps] of byFixture) {
  const result = srByKey.get(fixtureKey);
  if (!result) continue;
  const sorted = [...snaps].sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
  const first = sorted[0], last = sorted[sorted.length - 1];
  if (["VALUE", "NEAR"].includes(first.category)) { const r = settleRow(first, result); if (r) firstSeenRows.push(r); }
  if (["VALUE", "NEAR"].includes(last.category)) { const r = settleRow(last, result); if (r) lastPreMatchRows.push(r); }
}
function summarizeSimple(rows) {
  const n = rows.length;
  if (!n) return { n: 0 };
  const wins = rows.filter(r => r.settlement === "WIN").length;
  const profits = rows.map(r => r.unitProfit).filter(Number.isFinite);
  const netProfit = profits.reduce((a, b) => a + b, 0);
  return { n, wins, winRate: Number((wins / n).toFixed(3)), netProfitUnits: Number(netProfit.toFixed(3)), roi: Number((netProfit / n).toFixed(4)) };
}
report.firstSeenVsLastPreMatch = {
  note: "Оба варианта считаются одинаково и приводятся вместе -- не выбирается более выгодный задним числом. 'First Seen' и 'Last Pre-Match' берутся из разных снапшотов одного fixtureKey; категория VALUE/NEAR проверяется на СВОЁМ снапшоте каждого варианта (а не предполагается одинаковой).",
  firstSeen: summarizeSimple(firstSeenRows),
  lastPreMatch: summarizeSimple(lastPreMatchRows)
};

fs.writeFileSync(path.join(OUT, "stage2-performance.json"), JSON.stringify(report, null, 2));
console.log("=== ЭТАП 2: ФАКТИЧЕСКАЯ ЭФФЕКТИВНОСТЬ ===");
console.log(`Ожидающих расчёта (не включены в статистику): ${pending}`);
console.log(`Точка отсчёта периодов (referenceNow): ${now.toISOString()}`);
for (const [periodName] of periods) {
  console.log(`\n--- ${periodName} ---`);
  for (const cat of categories) console.log(`${cat}:`, JSON.stringify(report.byPeriodAndCategory[periodName][cat]));
}
console.log("\n--- First Seen vs Last Pre-Match ---");
console.log(JSON.stringify(report.firstSeenVsLastPreMatch, null, 1));
console.log(`\nПолный отчёт: ${path.join(OUT, "stage2-performance.json")}`);
