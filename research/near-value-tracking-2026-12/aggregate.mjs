#!/usr/bin/env node
// FVM — агрегирует ledger.jsonl (накопленные дни Telegram-сигналов,
// подтверждённые пользователем вручную по реальным результатам) и считает:
// win/loss, чистую прибыль при плоской ставке 1u, ROI, и разрыв между
// заявленной моделью вероятностью и реальной частотой попаданий. Никогда
// не делает вывод при выборке ниже пре-регистрированных порогов (те же
// 50/100 сигналов, что в research/v2h-decision-shadow-2026-10-24/).
//
// Запуск: node aggregate.mjs [--ledger ledger.jsonl] [--by-league] [--by-day]

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const VALUE_SIGNAL_MIN = 50, VALUE_SIGNAL_PREFERRED = 100;

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) { if (argv[i].startsWith("--")) { out[argv[i].slice(2)] = argv[i + 1]?.startsWith("--") || argv[i + 1] === undefined ? true : argv[i + 1]; if (out[argv[i].slice(2)] !== true) i += 1; } }
  return out;
}

function readLedger(file) {
  return fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
}

function sufficiency(n) {
  return n < VALUE_SIGNAL_MIN ? "INSUFFICIENT_VALUE_SIGNALS" : n < VALUE_SIGNAL_PREFERRED ? "MINIMUM_MET_BELOW_PREFERRED" : "PREFERRED_MET";
}

function summarize(rows) {
  const n = rows.length;
  if (!n) return { n: 0, sufficiency: sufficiency(0) };
  const wins = rows.filter(r => r.outcome === "WIN").length;
  const losses = rows.filter(r => r.outcome === "LOSS").length;
  const partial = rows.filter(r => r.outcome.startsWith("PARTIAL")).length;
  const totalProfit = rows.reduce((s, r) => s + (Number(r.profitUnits) || 0), 0);
  const withProbability = rows.filter(r => Number.isFinite(r.modelProbability));
  const correctSide = withProbability.filter(r => r.outcome === "WIN" || r.outcome === "PARTIAL_WIN").length;
  const meanStatedProbability = withProbability.length ? withProbability.reduce((s, r) => s + r.modelProbability, 0) / withProbability.length / 100 : null;
  const realizedHitRate = withProbability.length ? correctSide / withProbability.length : null;
  return {
    n, wins, losses, partial,
    totalProfitUnits: Number(totalProfit.toFixed(2)),
    roi: Number((totalProfit / n).toFixed(4)),
    sufficiency: sufficiency(n),
    probabilityCheck: withProbability.length ? {
      n: withProbability.length,
      meanStatedProbability: Number(meanStatedProbability.toFixed(3)),
      realizedHitRate: Number(realizedHitRate.toFixed(3)),
      overconfidenceGapPP: Number(((meanStatedProbability - realizedHitRate) * 100).toFixed(1))
    } : null
  };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const ledgerPath = path.resolve(args.ledger || "ledger.jsonl");
  const rows = readLedger(ledgerPath);

  console.log(`=== Накопленная статистика: ${ledgerPath} ===`);
  console.log(`Всего записей: ${rows.length}`);
  console.log("");

  const overall = summarize(rows);
  console.log("--- Итог (все дни вместе) ---");
  console.log(JSON.stringify(overall, null, 2));

  if (args["by-day"]) {
    console.log("\n--- По дням ---");
    const byDay = {};
    for (const r of rows) (byDay[r.date] ||= []).push(r);
    for (const date of Object.keys(byDay).sort()) {
      console.log(`${date}:`, JSON.stringify(summarize(byDay[date])));
    }
  }

  if (args["by-league"]) {
    console.log("\n--- По лигам ---");
    const byLeague = {};
    for (const r of rows) (byLeague[r.league] ||= []).push(r);
    for (const league of Object.keys(byLeague).sort()) {
      console.log(`${league}:`, JSON.stringify(summarize(byLeague[league])));
    }
  }

  if (args["by-category"]) {
    console.log("\n--- По категории ---");
    const byCat = {};
    for (const r of rows) (byCat[r.category || "LEGACY_NO_CATEGORY"] ||= []).push(r);
    for (const cat of Object.keys(byCat).sort()) {
      console.log(`${cat}:`, JSON.stringify(summarize(byCat[cat])));
    }
  }

  if (overall.sufficiency === "INSUFFICIENT_VALUE_SIGNALS") {
    console.log(`\nВНИМАНИЕ: ${overall.n} сигналов — ниже порога ${VALUE_SIGNAL_MIN} для вывода о доходности. Продолжайте накапливать дни.`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main();

export { summarize, readLedger, sufficiency };
