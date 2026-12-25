#!/usr/bin/env node
// Этап 1 (перепроверка) -- несколько независимых методов оценки
// неопределённости для VALUE (n=12), чтобы проверить, не является ли
// "CI исключает ноль" из предыдущего отчёта артефактом выбора blockSize.

import path from "node:path";
import fs from "node:fs";
import { readJsonl } from "../fvm-real-audit-2026-12/lib.mjs";

const LOGS = process.argv[2] || "/home/user/fvm-audit/logs";
const OUT = process.argv[3] || "./out";
fs.mkdirSync(OUT, { recursive: true });

const marketBets = readJsonl(path.join(LOGS, "market-bets.jsonl"));
const preds = marketBets.filter(e => e.type === "MARKET_BET_PREDICTION" && e.category === "VALUE");
const results = new Map(marketBets.filter(e => e.type === "MARKET_BET_RESULT").map(e => [e.snapshotKey, e]));
const rows = preds.map(p => ({ ...p, result: results.get(p.snapshotKey) })).filter(r => r.result);
rows.sort((a, b) => new Date(a.kickoff) - new Date(b.kickoff));
const profits = rows.map(r => r.result.unitProfit);
const n = profits.length;
const mean = profits.reduce((a, b) => a + b, 0) / n;

function mulberry32(seed) { return function () { seed |= 0; seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

// (a) обычный (iid) бутстрэп -- не предполагает временной зависимости между
// отдельными ставками (уместнее здесь: часть ставок синхронна по времени,
// блочная структура по kickoff не отражает реальной последовательной
// зависимости при таком n).
function iidBootstrapCI(values, { iterations = 5000, seed = 7 } = {}) {
  const rand = mulberry32(seed), m = values.length, means = [];
  for (let i = 0; i < iterations; i++) {
    let s = 0; for (let k = 0; k < m; k++) s += values[Math.floor(rand() * m)];
    means.push(s / m);
  }
  means.sort((a, b) => a - b);
  const lower = means[Math.floor(0.025 * iterations)], upper = means[Math.ceil(0.975 * iterations) - 1];
  return { lower, upper, excludesZero: lower > 0 || upper < 0 };
}

// (b) блочный бутстрэп при нескольких blockSize -- проверка чувствительности
function blockBootstrapCI(values, blockSize, { iterations = 5000, seed = 42 } = {}) {
  const m = values.length;
  if (blockSize >= m) return iidBootstrapCI(values, { iterations, seed });
  const rand = mulberry32(seed), numBlocks = Math.ceil(m / blockSize), means = [];
  for (let iter = 0; iter < iterations; iter++) {
    const sample = [];
    for (let b = 0; b < numBlocks && sample.length < m; b++) {
      const start = Math.floor(rand() * (m - blockSize + 1));
      for (let k = 0; k < blockSize && sample.length < m; k++) sample.push(values[start + k]);
    }
    means.push(sample.reduce((a, b) => a + b, 0) / sample.length);
  }
  means.sort((a, b) => a - b);
  const lower = means[Math.floor(0.025 * iterations)], upper = means[Math.ceil(0.975 * iterations) - 1];
  return { lower, upper, excludesZero: lower > 0 || upper < 0 };
}

// (c) t-распределение (нормальное приближение, информативно, но не точно для такого n и асимметричного распределения профитов)
function tCI(values) {
  const m = values.length, mu = values.reduce((a, b) => a + b, 0) / m;
  const variance = values.reduce((s, v) => s + (v - mu) ** 2, 0) / (m - 1);
  const se = Math.sqrt(variance / m);
  // t critical value for df=11, 95% two-sided ~= 2.201
  const tCrit = 2.201;
  return { lower: mu - tCrit * se, upper: mu + tCrit * se, se, excludesZero: mu - tCrit * se > 0 || mu + tCrit * se < 0 };
}

// (d) точный знаковый тест (sign test) на медиану=0: при 4 победах из 12 -- насколько это необычно, если бы W/L были равновероятны (50/50)?
function signTestExactTwoSided(wins, n) {
  function binom(n, k) { let r = 1; for (let i = 0; i < k; i++) r = r * (n - i) / (i + 1); return r; }
  function pmf(k, n, p) { return binom(n, k) * p ** k * (1 - p) ** (n - k); }
  const p = 0.5;
  const observed = pmf(wins, n, p);
  let pValue = 0;
  for (let k = 0; k <= n; k++) { const pk = pmf(k, n, p); if (pk <= observed + 1e-12) pValue += pk; }
  return { wins, n, pValueTwoSided: pValue };
}

const wins = rows.filter(r => r.result.settlement === "WIN").length;

const report = {
  n, mean: Number(mean.toFixed(4)), profits,
  note: "Проверка устойчивости вывода 'CI исключает ноль' к выбору метода. Если вывод держится только на одном конкретном blockSize -- он не надёжен.",
  iidBootstrap: iidBootstrapCI(profits),
  blockBootstrapByBlockSize: { 1: blockBootstrapCI(profits, 1), 2: blockBootstrapCI(profits, 2), 3: blockBootstrapCI(profits, 3), 4: blockBootstrapCI(profits, 4), 6: blockBootstrapCI(profits, 6) },
  tDistributionApprox: tCI(profits),
  signTestOnWinRate: signTestExactTwoSided(wins, n)
};

fs.writeFileSync(path.join(OUT, "stage1-recheck-ci.json"), JSON.stringify(report, null, 2));
console.log("=== Перепроверка CI для VALUE (n=12) ===");
console.log(JSON.stringify(report, null, 1));
