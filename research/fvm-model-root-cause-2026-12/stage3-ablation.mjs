#!/usr/bin/env node
// Этап 3 -- эмпирическая абляция реальных компонентов модели. Все три
// триплета (teamStrengthProbability/formProbability/consensusProbability)
// уже логируются production-кодом на каждом SNAPSHOT (см. analyseFixture,
// src/engine/analyse.js) -- ничего не реимплементируется, сравнивается
// РЕАЛЬНЫЙ вывод каждого компонента против фактического исхода.

import path from "node:path";
import fs from "node:fs";
import { readJsonl, mean, blockBootstrapCI } from "../fvm-real-audit-2026-12/lib.mjs";

const LOGS = process.argv[2] || "/home/user/fvm-audit/logs";
const OUT = process.argv[3] || "./out";
fs.mkdirSync(OUT, { recursive: true });
const SIDES = ["home", "draw", "away"];
function brier(p, actual) { return SIDES.reduce((s, k) => s + (p[k] - (k === actual ? 1 : 0)) ** 2, 0); }
function logLoss(p, actual) { return -Math.log(Math.max(1e-9, p[actual])); }
function topPick(p) { const v = SIDES.map(s => p[s]); return SIDES[v.indexOf(Math.max(...v))]; }

const predictionHistory = readJsonl(path.join(LOGS, "predictions.jsonl"));
const snapshots = predictionHistory.filter(e => e.type === "SNAPSHOT" && e.market === "1X2" && e.consensusProbability && e.teamStrengthProbability && e.formProbability);
const snapshotResults = predictionHistory.filter(e => e.type === "SNAPSHOT_RESULT");
function actualFromScore(score) {
  if (!score || !Number.isFinite(score.home) || !Number.isFinite(score.away)) return null;
  return score.home > score.away ? "home" : score.home < score.away ? "away" : "draw";
}
const resultByFixtureKey = new Map(snapshotResults.map(r => [r.fixtureKey, { ...r, actual: actualFromScore(r.finalScore) }]));

// one row per fixtureKey = the LAST scan before kickoff with full sub-probabilities (consistent with "last pre-match" used throughout this audit)
const byFixture = new Map();
for (const s of snapshots) { (byFixture.get(s.fixtureKey) || byFixture.set(s.fixtureKey, []).get(s.fixtureKey)).push(s); }
const rows = [];
for (const [fixtureKey, scans] of byFixture) {
  const result = resultByFixtureKey.get(fixtureKey);
  if (!result || !result.actual) continue;
  const last = [...scans].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))[0];
  rows.push({ fixtureKey, actual: result.actual, teamStrength: last.teamStrengthProbability, form: last.formProbability, consensus: last.consensusProbability, consensusWeights: last.consensusWeights, modelAgreement: last.modelAgreement, kickoff: last.kickoff });
}

function summarize(rows, getP) {
  if (!rows.length) return { n: 0 };
  const briers = rows.map(r => brier(getP(r), r.actual));
  const logLosses = rows.map(r => logLoss(getP(r), r.actual));
  const correct = rows.filter(r => topPick(getP(r)) === r.actual).length;
  return { n: rows.length, meanBrier: Number(mean(briers).toFixed(4)), meanLogLoss: Number(mean(logLosses).toFixed(4)), topPickAccuracy: Number((correct / rows.length).toFixed(4)) };
}
const ablation = {
  n: rows.length,
  teamStrengthAlone: summarize(rows, r => r.teamStrength),
  formAlone: summarize(rows, r => r.form),
  consensusBlended: summarize(rows, r => r.consensus),
};
// does blending HELP vs the better of its two inputs, per-match?
const perMatchBest = rows.map(r => Math.min(brier(r.teamStrength, r.actual), brier(r.form, r.actual)));
const perMatchBlend = rows.map(r => brier(r.consensus, r.actual));
ablation.blendMinusBestSingleComponentCI = blockBootstrapCI(perMatchBlend.map((b, i) => b - perMatchBest[i]));
ablation.note = "blendMinusBestSingleComponentCI > 0 означает, что смешивание teamStrength+form в среднем ХУЖЕ, чем просто взять лучший из двух компонентов постфактум (оракульно, не практически достижимо) -- используется только как диагностика потенциала, не как реальная альтернатива.";

// --- Зависимость качества блендинга от веса teamStrength (как смешивание конкретно влияет на калибровку) ---
function weightBucket(w) { return w < 0.3 ? "<0.3" : w < 0.5 ? "0.3-0.49" : w < 0.7 ? "0.5-0.69" : ">=0.7"; }
const byWeight = {};
for (const r of rows) {
  const w = r.consensusWeights?.teamStrength;
  if (!Number.isFinite(w)) continue;
  const b = weightBucket(w);
  (byWeight[b] ||= []).push(r);
}
ablation.byTeamStrengthWeight = Object.fromEntries(Object.entries(byWeight).map(([k, g]) => [k, summarize(g, r => r.consensus)]));

// --- Завышение вероятностей андердогов: разбивка Brier/calibration по собственной заявленной вероятности фаворита (consensus-blended) ---
function calibrationByConfidenceBand(rows, getP) {
  const buckets = { "favorite_<40": [], "favorite_40-60": [], "favorite_60-80": [], "favorite_80-100": [] };
  for (const r of rows) {
    const p = getP(r); const top = Math.max(...SIDES.map(s => p[s])); const topKey = SIDES[SIDES.map(s => p[s]).indexOf(top)];
    const bucket = top < 0.4 ? "favorite_<40" : top < 0.6 ? "favorite_40-60" : top < 0.8 ? "favorite_60-80" : "favorite_80-100";
    buckets[bucket].push({ confidence: top, hit: topKey === r.actual ? 1 : 0 });
  }
  return Object.fromEntries(Object.entries(buckets).map(([k, g]) => [k, g.length ? { n: g.length, meanStatedConfidence: Number(mean(g.map(x => x.confidence)).toFixed(3)), realizedAccuracy: Number(mean(g.map(x => x.hit)).toFixed(3)), overconfidenceGapPP: Number(((mean(g.map(x => x.confidence)) - mean(g.map(x => x.hit))) * 100).toFixed(1)) } : { n: 0 }]));
}
const underdogCheck = {
  note: "'Андердог' здесь -- сторона с НИЗКОЙ заявленной consensus-вероятностью (вместо фаворита); проверяем калибровку именно по заявленной вероятности топ-пика в каждом диапазоне (favorite confidence bands), что косвенно показывает завышение/занижение вероятностей по всему спектру, включая противоположную (андердог) сторону через дополнение.",
  consensusCalibrationByConfidenceBand: calibrationByConfidenceBand(rows, r => r.consensus),
  teamStrengthCalibrationByConfidenceBand: calibrationByConfidenceBand(rows, r => r.teamStrength)
};

// per-side (not just top-pick) calibration: for each of home/draw/away as the SELECTED side with a given stated probability band, how often does it actually win? This directly targets "почему переоцениваются вероятности андердогов" -- low stated probability sides should win ~p% of the time if calibrated.
function perSideCalibration(rows, getP) {
  const bands = [[0, 0.1], [0.1, 0.2], [0.2, 0.3], [0.3, 0.4], [0.4, 0.6], [0.6, 0.8], [0.8, 1.01]];
  const result = {};
  for (const [lo, hi] of bands) {
    const points = [];
    for (const r of rows) for (const side of SIDES) { const p = getP(r)[side]; if (p >= lo && p < hi) points.push({ p, hit: side === r.actual ? 1 : 0 }); }
    if (points.length) result[`${lo}-${hi}`] = { n: points.length, meanStated: Number(mean(points.map(x => x.p)).toFixed(3)), realized: Number(mean(points.map(x => x.hit)).toFixed(3)), gapPP: Number(((mean(points.map(x => x.p)) - mean(points.map(x => x.hit))) * 100).toFixed(1)) };
  }
  return result;
}
underdogCheck.perSideCalibrationConsensus = perSideCalibration(rows, r => r.consensus);
underdogCheck.perSideCalibrationTeamStrength = perSideCalibration(rows, r => r.teamStrength);
underdogCheck.perSideCalibrationForm = perSideCalibration(rows, r => r.form);

const report = { generatedAt: new Date().toISOString(), ablation, underdogCheck };
fs.writeFileSync(path.join(OUT, "stage3-ablation.json"), JSON.stringify(report, null, 2));
console.log("=== ЭТАП 3: АБЛЯЦИЯ КОМПОНЕНТОВ ===");
console.log(JSON.stringify(report, null, 1));
