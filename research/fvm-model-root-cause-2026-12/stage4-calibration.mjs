#!/usr/bin/env node
// Этап 4 -- простые альтернативы калибровки (на ПОЛНЫХ данных, для
// разведки; walk-forward проверка победителя -- в Этапе 5, без повторной
// настройки на тесте). Используется реальный dual-shadow.jsonl (Production
// probability + market closingNoVig + actual на каждом SHADOW_RESULT, уже
// объединены в одном событии).

import path from "node:path";
import fs from "node:fs";
import { readJsonl, mean } from "../fvm-real-audit-2026-12/lib.mjs";

const LOGS = process.argv[2] || "/home/user/fvm-audit/logs";
const OUT = process.argv[3] || "./out";
fs.mkdirSync(OUT, { recursive: true });
const SIDES = ["home", "draw", "away"];
function brier(p, actual) { return SIDES.reduce((s, k) => s + (p[k] - (k === actual ? 1 : 0)) ** 2, 0); }
function logLoss(p, actual) { return -Math.log(Math.max(1e-9, p[actual])); }
function normalize(p) { const s = SIDES.reduce((a, k) => a + p[k], 0); return Object.fromEntries(SIDES.map(k => [k, p[k] / s])); }

const dualShadow = readJsonl(path.join(LOGS, "dual-shadow.jsonl"));
const predictionsByKey = new Map(dualShadow.filter(e => e.type === "SHADOW_PREDICTION").map(p => [p.snapshotKey, p]));
const shadowResults = dualShadow.filter(e => e.type === "SHADOW_RESULT").filter(r => r.marketBenchmark?.closingNoVig);
const rows = shadowResults.map(r => {
  const pred = predictionsByKey.get(r.snapshotKey);
  const production = pred?.models?.production?.probability;
  if (!production) return null;
  return { snapshotKey: r.snapshotKey, actual: r.actual, production, market: r.marketBenchmark.closingNoVig };
}).filter(Boolean);

function evaluate(label, rows, calibrateFn) {
  const briers = [], logLosses = [];
  for (const r of rows) { const p = calibrateFn(r); briers.push(brier(p, r.actual)); logLosses.push(logLoss(p, r.actual)); }
  return { label, n: rows.length, meanBrier: Number(mean(briers).toFixed(4)), meanLogLoss: Number(mean(logLosses).toFixed(4)) };
}

const results = [];
results.push(evaluate("raw_production", rows, r => r.production));
results.push(evaluate("raw_market", rows, r => r.market));
for (const alpha of [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1.0]) {
  results.push(evaluate(`blend_alpha=${alpha}(model)`, rows, r => normalize(Object.fromEntries(SIDES.map(s => [s, alpha * r.production[s] + (1 - alpha) * r.market[s]])))));
}

// --- Temperature scaling (мультиклассовая, лог-вероятности как псевдо-логиты) ---
function temperatureScale(p, T) { const logits = SIDES.map(s => Math.log(Math.max(1e-9, p[s])) / T); const maxL = Math.max(...logits); const exps = logits.map(l => Math.exp(l - maxL)); const sum = exps.reduce((a, b) => a + b, 0); return Object.fromEntries(SIDES.map((s, i) => [s, exps[i] / sum])); }
let bestT = 1, bestLL = Infinity;
for (let T = 0.5; T <= 3.0; T += 0.05) {
  const ll = mean(rows.map(r => logLoss(temperatureScale(r.production, T), r.actual)));
  if (ll < bestLL) { bestLL = ll; bestT = T; }
}
results.push(evaluate(`temperature_scaling(T=${bestT.toFixed(2)}, выбрано на полных данных -- см. Этап 5 для честной проверки)`, rows, r => temperatureScale(r.production, bestT)));

// --- Platt (логистическая) калибровка и изотоническая регрессия: на СТЭКИРОВАННЫХ (сторона, p_model, исход) наблюдениях ---
const stacked = [];
for (const r of rows) for (const s of SIDES) stacked.push({ p: r.production[s], hit: s === r.actual ? 1 : 0 });
stacked.sort((a, b) => a.p - b.p);

function fitPlatt(stacked, { iterations = 500, lr = 0.5 } = {}) {
  // логистическая регрессия: hit ~ sigmoid(a + b*logit(p)); обучение градиентным спуском
  const logit = p => Math.log(p / (1 - p));
  const x = stacked.map(s => logit(Math.min(0.999, Math.max(0.001, s.p))));
  const y = stacked.map(s => s.hit);
  let a = 0, b = 1;
  const n = x.length;
  for (let iter = 0; iter < iterations; iter++) {
    let da = 0, db = 0;
    for (let i = 0; i < n; i++) { const pred = 1 / (1 + Math.exp(-(a + b * x[i]))); const err = pred - y[i]; da += err; db += err * x[i]; }
    a -= lr * da / n; b -= lr * db / n;
  }
  return { a, b, apply: p => 1 / (1 + Math.exp(-(a + b * logit(Math.min(0.999, Math.max(0.001, p)))))) };
}
const platt = fitPlatt(stacked);
results.push(evaluate(`platt_scaling(a=${platt.a.toFixed(3)}, b=${platt.b.toFixed(3)})`, rows, r => normalize(Object.fromEntries(SIDES.map(s => [s, platt.apply(r.production[s])])))));

// Изотоническая регрессия (PAVA) на тех же стэкированных наблюдениях
function isotonicFit(sortedStacked) {
  const blocks = sortedStacked.map(s => ({ sumY: s.hit, n: 1, minX: s.p, maxX: s.p }));
  let i = 0;
  while (i < blocks.length - 1) {
    if (blocks[i].sumY / blocks[i].n > blocks[i + 1].sumY / blocks[i + 1].n) {
      blocks[i] = { sumY: blocks[i].sumY + blocks[i + 1].sumY, n: blocks[i].n + blocks[i + 1].n, minX: blocks[i].minX, maxX: blocks[i + 1].maxX };
      blocks.splice(i + 1, 1);
      if (i > 0) i -= 1;
    } else i += 1;
  }
  return blocks.map(b => ({ x: (b.minX + b.maxX) / 2, y: b.sumY / b.n, minX: b.minX, maxX: b.maxX }));
}
const isoBlocks = isotonicFit(stacked);
function isotonicApply(p, blocks) {
  for (const b of blocks) if (p <= b.maxX) return b.y;
  return blocks[blocks.length - 1].y;
}
results.push(evaluate(`isotonic_regression(${isoBlocks.length} блоков)`, rows, r => normalize(Object.fromEntries(SIDES.map(s => [s, isotonicApply(r.production[s], isoBlocks)])))));

const report = { generatedAt: new Date().toISOString(), n: rows.length, note: "Разведка на ПОЛНЫХ данных -- без train/test разделения. Победитель должен быть перепроверен walk-forward в Этапе 5 без повторной настройки на holdout.", results: results.sort((a, b) => a.meanBrier - b.meanBrier) };
fs.writeFileSync(path.join(OUT, "stage4-calibration.json"), JSON.stringify(report, null, 2));
console.log("=== ЭТАП 4: АЛЬТЕРНАТИВЫ КАЛИБРОВКИ (разведка на полных данных) ===");
console.log(JSON.stringify(report.results, null, 1));
