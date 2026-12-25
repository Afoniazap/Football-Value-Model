#!/usr/bin/env node
// Этап 5 -- walk-forward проверка находки Этапа 4 (рыночный ноу-виг
// бейзлайн лучше любой калибровки модели). Параметры (alpha смешивания,
// температура T, Platt a/b) подбираются ТОЛЬКО на прошлых фолдах,
// применяются к следующему -- без повторной настройки на тесте.
// Хронологическое разбиение по kickoff, 5 последовательных фолдов.

import path from "node:path";
import fs from "node:fs";
import { readJsonl, mean, blockBootstrapCI } from "../fvm-real-audit-2026-12/lib.mjs";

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
  return { snapshotKey: r.snapshotKey, actual: r.actual, production, market: r.marketBenchmark.closingNoVig, kickoff: pred.kickoff, competitionCode: pred.competitionCode };
}).filter(Boolean).sort((a, b) => new Date(a.kickoff) - new Date(b.kickoff));

const FOLDS = 5;
const foldSize = Math.ceil(rows.length / FOLDS);
const folds = Array.from({ length: FOLDS }, (_, i) => rows.slice(i * foldSize, (i + 1) * foldSize));

function fitBestAlpha(trainRows) {
  let best = { alpha: 0, brier: Infinity };
  for (let alpha = 0; alpha <= 1.001; alpha += 0.1) {
    const b = mean(trainRows.map(r => brier(normalize(Object.fromEntries(SIDES.map(s => [s, alpha * r.production[s] + (1 - alpha) * r.market[s]]))), r.actual)));
    if (b < best.brier) best = { alpha: Number(alpha.toFixed(2)), brier: b };
  }
  return best.alpha;
}
function temperatureScale(p, T) { const logits = SIDES.map(s => Math.log(Math.max(1e-9, p[s])) / T); const maxL = Math.max(...logits); const exps = logits.map(l => Math.exp(l - maxL)); const sum = exps.reduce((a, b) => a + b, 0); return Object.fromEntries(SIDES.map((s, i) => [s, exps[i] / sum])); }
function fitBestTemperature(trainRows) {
  let best = { T: 1, ll: Infinity };
  for (let T = 0.5; T <= 3.0; T += 0.1) {
    const ll = mean(trainRows.map(r => logLoss(temperatureScale(r.production, T), r.actual)));
    if (ll < best.ll) best = { T: Number(T.toFixed(2)), ll };
  }
  return best.T;
}
function fitPlatt(trainRows, { iterations = 300, lr = 0.5 } = {}) {
  const stacked = []; for (const r of trainRows) for (const s of SIDES) stacked.push({ p: r.production[s], hit: s === r.actual ? 1 : 0 });
  const logit = p => Math.log(p / (1 - p));
  const x = stacked.map(s => logit(Math.min(0.999, Math.max(0.001, s.p)))), y = stacked.map(s => s.hit);
  let a = 0, b = 1; const n = x.length;
  for (let iter = 0; iter < iterations; iter++) {
    let da = 0, db = 0;
    for (let i = 0; i < n; i++) { const pred = 1 / (1 + Math.exp(-(a + b * x[i]))); const err = pred - y[i]; da += err; db += err * x[i]; }
    a -= lr * da / n; b -= lr * db / n;
  }
  return { a, b, apply: p => 1 / (1 + Math.exp(-(a + b * logit(Math.min(0.999, Math.max(0.001, p)))))) };
}

const methods = ["raw_market", "raw_production", "blend_alpha_fit", "temperature_scaling_fit", "platt_scaling_fit"];
const outOfSample = Object.fromEntries(methods.map(m => [m, []]));
const chosenParams = [];

for (let k = 1; k < FOLDS; k++) {
  const train = folds.slice(0, k).flat();
  const test = folds[k];
  if (!test.length) continue;
  const alpha = fitBestAlpha(train);
  const T = fitBestTemperature(train);
  const platt = fitPlatt(train);
  chosenParams.push({ fold: k, trainN: train.length, testN: test.length, alpha, T, plattA: Number(platt.a.toFixed(3)), plattB: Number(platt.b.toFixed(3)) });
  for (const r of test) {
    outOfSample.raw_market.push(brier(r.market, r.actual));
    outOfSample.raw_production.push(brier(r.production, r.actual));
    outOfSample.blend_alpha_fit.push(brier(normalize(Object.fromEntries(SIDES.map(s => [s, alpha * r.production[s] + (1 - alpha) * r.market[s]]))), r.actual));
    outOfSample.temperature_scaling_fit.push(brier(temperatureScale(r.production, T), r.actual));
    outOfSample.platt_scaling_fit.push(brier(normalize(Object.fromEntries(SIDES.map(s => [s, platt.apply(r.production[s])]))), r.actual));
  }
}

const summary = Object.fromEntries(methods.map(m => [m, { n: outOfSample[m].length, meanBrierOutOfSample: Number(mean(outOfSample[m]).toFixed(4)) }]));
summary.productionMinusMarketCI_outOfSample = blockBootstrapCI(outOfSample.raw_production.map((b, i) => b - outOfSample.raw_market[i]));
summary.blendMinusMarketCI_outOfSample = blockBootstrapCI(outOfSample.blend_alpha_fit.map((b, i) => b - outOfSample.raw_market[i]));

// --- Устойчивость по чемпионату и периоду (только для финальных 4 фолдов теста, объединённых) ---
const allTestRows = folds.slice(1).flat();
const byCompetition = {};
for (let i = 0; i < allTestRows.length; i++) {
  const r = allTestRows[i];
  const code = r.competitionCode || "UNKNOWN";
  (byCompetition[code] ||= { marketBriers: [], productionBriers: [] });
}
// re-walk to attach per-row OOS briers correctly aligned with allTestRows (folds 1..4 test sets concatenated in order)
let idx = 0;
for (let k = 1; k < FOLDS; k++) {
  const test = folds[k];
  for (const r of test) {
    const code = r.competitionCode || "UNKNOWN";
    byCompetition[code].marketBriers.push(outOfSample.raw_market[idx]);
    byCompetition[code].productionBriers.push(outOfSample.raw_production[idx]);
    idx++;
  }
}
const stabilityByCompetition = Object.fromEntries(Object.entries(byCompetition).filter(([, v]) => v.marketBriers.length >= 15).map(([code, v]) => [code, { n: v.marketBriers.length, meanMarketBrier: Number(mean(v.marketBriers).toFixed(4)), meanProductionBrier: Number(mean(v.productionBriers).toFixed(4)), marketBetter: mean(v.marketBriers) < mean(v.productionBriers) }]));

const report = {
  generatedAt: new Date().toISOString(),
  note: "Параметры alpha/T/Platt(a,b) подбирались ТОЛЬКО на предыдущих фолдах (walk-forward), применены к следующему без повторной настройки. raw_market/raw_production не требуют подбора параметров (приведены как неподгоняемая база).",
  foldsUsed: FOLDS, chosenParamsPerFold: chosenParams,
  outOfSampleSummary: summary,
  stabilityByCompetition
};
fs.writeFileSync(path.join(OUT, "stage5-walkforward.json"), JSON.stringify(report, null, 2));
console.log("=== ЭТАП 5: WALK-FORWARD ПРОВЕРКА ===");
console.log(JSON.stringify(report, null, 1));
