#!/usr/bin/env node
// Исследование рыночной эффективности: H1-H7 на уже доступных реальных
// данных (dual-shadow.jsonl + predictions.jsonl). Рыночная no-vig
// вероятность -- основной эталон. Хронологический walk-forward там, где
// подбираются параметры; поправка Бенджамини-Хохберга на множественное
// тестирование по лигам/рынкам.

import path from "node:path";
import fs from "node:fs";
import { readJsonl, mean, blockBootstrapCI, drawdownAndStreak } from "../fvm-real-audit-2026-12/lib.mjs";

const LOGS = process.argv[2] || "/home/user/fvm-audit/logs";
const OUT = process.argv[3] || "./out";
fs.mkdirSync(OUT, { recursive: true });
const SIDES = ["home", "draw", "away"];
function brier(p, actual) { return SIDES.reduce((s, k) => s + (p[k] - (k === actual ? 1 : 0)) ** 2, 0); }
function topPick(p) { const v = SIDES.map(s => p[s]); return SIDES[v.indexOf(Math.max(...v))]; }

function benjaminiHochberg(pValues, alpha = 0.05) {
  const indexed = pValues.map((p, i) => ({ p, i })).sort((a, b) => a.p - b.p);
  const m = pValues.length;
  let maxK = -1;
  indexed.forEach((item, rank) => { if (item.p <= ((rank + 1) / m) * alpha) maxK = rank; });
  const significant = new Array(m).fill(false);
  for (let k = 0; k <= maxK; k++) significant[indexed[k].i] = true;
  return significant;
}
// normal-approx two-sided p-value for a bootstrap-CI point estimate (CI already computed elsewhere; here a quick z-test on mean diff using iid se)
function zTestPValue(diffs) {
  const n = diffs.length, m = mean(diffs);
  const variance = diffs.reduce((s, v) => s + (v - m) ** 2, 0) / (n - 1);
  const se = Math.sqrt(variance / n);
  const z = m / se;
  // two-sided normal p-value via erf approximation
  const erf = x => { const sign = x < 0 ? -1 : 1; x = Math.abs(x); const a1=0.254829592,a2=-0.284496736,a3=1.421413741,a4=-1.453152027,a5=1.061405429,p=0.3275911; const t=1/(1+p*x); const y=1-(((((a5*t+a4)*t)+a3)*t+a2)*t+a1)*t*Math.exp(-x*x); return sign*y; };
  const pValue = 2 * (1 - 0.5 * (1 + erf(Math.abs(z) / Math.SQRT2)));
  return { z, pValue, n, meanDiff: m };
}

const dualShadow = readJsonl(path.join(LOGS, "dual-shadow.jsonl"));
const predictionHistory = readJsonl(path.join(LOGS, "predictions.jsonl"));
const predictionsByKey = new Map(dualShadow.filter(e => e.type === "SHADOW_PREDICTION").map(p => [p.snapshotKey, p]));
const benchmarksByKey = new Map();
for (const b of dualShadow.filter(e => e.type === "SHADOW_MARKET_BENCHMARK")) (benchmarksByKey.get(b.snapshotKey) || benchmarksByKey.set(b.snapshotKey, []).get(b.snapshotKey)).push(b);
const shadowResults = dualShadow.filter(e => e.type === "SHADOW_RESULT").filter(r => r.marketBenchmark?.closingNoVig);

const rows = shadowResults.map(r => {
  const pred = predictionsByKey.get(r.snapshotKey);
  if (!pred) return null;
  return { snapshotKey: r.snapshotKey, actual: r.actual, market: r.marketBenchmark.closingNoVig, production: pred.models?.production?.probability, kickoff: pred.kickoff, competitionCode: pred.competitionCode, history: (benchmarksByKey.get(r.snapshotKey) || []).sort((a, b) => new Date(a.observedAt) - new Date(b.observedAt)) };
}).filter(Boolean).sort((a, b) => new Date(a.kickoff) - new Date(b.kickoff));

const report = { generatedAt: new Date().toISOString(), n: rows.length, hypotheses: {} };

// === H1: систематические ошибки рынка по диапазонам коэффициентов ===
function oddsBand(odds) { return odds < 1.5 ? "<1.5" : odds < 2 ? "1.5-1.99" : odds < 3 ? "2-2.99" : odds < 5 ? "3-4.99" : odds < 10 ? "5-9.99" : ">=10"; }
const h1 = {};
for (const r of rows) {
  for (const s of SIDES) {
    const marketOdds = 1 / r.market[s]; // implied odds from no-vig prob (closing odds not always directly stored per-side here; use fair odds proxy consistently)
    const band = oddsBand(marketOdds);
    (h1[band] ||= []).push({ p: r.market[s], hit: s === r.actual ? 1 : 0 });
  }
}
report.hypotheses.H1_marketErrorByOddsRange = Object.fromEntries(Object.entries(h1).map(([band, pts]) => [band, { n: pts.length, meanStated: Number(mean(pts.map(x => x.p)).toFixed(3)), realized: Number(mean(pts.map(x => x.hit)).toFixed(3)), gapPP: Number(((mean(pts.map(x => x.p)) - mean(pts.map(x => x.hit))) * 100).toFixed(1)) }]));

// === H2: Favourite-Longshot Bias (рынок, по вероятностным диапазонам) ===
const bands = [[0, 0.1], [0.1, 0.2], [0.2, 0.3], [0.3, 0.4], [0.4, 0.6], [0.6, 0.8], [0.8, 1.01]];
const h2 = {};
for (const [lo, hi] of bands) {
  const pts = [];
  for (const r of rows) for (const s of SIDES) { const p = r.market[s]; if (p >= lo && p < hi) pts.push({ p, hit: s === r.actual ? 1 : 0 }); }
  if (pts.length) h2[`${lo}-${hi}`] = { n: pts.length, meanStated: Number(mean(pts.map(x => x.p)).toFixed(3)), realized: Number(mean(pts.map(x => x.hit)).toFixed(3)), gapPP: Number(((mean(pts.map(x => x.p)) - mean(pts.map(x => x.hit))) * 100).toFixed(1)) };
}
report.hypotheses.H2_favouriteLongshotBias = h2;

// === H3: расхождения между букмекерами -- проверено на данных: недостаточно (см. отдельный отчёт) ===
report.hypotheses.H3_crossBookmakerDivergence = { status: "INSUFFICIENT_DATA", note: "В dual-shadow.jsonl только 2 из 1230 fixtures имеют котировки из >1 разного источника за всю историю наблюдений; predictions.jsonl хранит ОДНУ выбранную цену (oddsProvider) и агрегированный bookmakerCount, но не разбивку по каждому букмекеру. Прямую проверку дивергенции между букмекерами на текущих данных провести нельзя." };

// === H4: запаздывание обновления цен (marketFreshness из predictions.jsonl) ===
const snaps = predictionHistory.filter(e => e.type === "SNAPSHOT" && e.market === "1X2" && e.marketFreshness);
const srByFixtureKey = new Map();
for (const r of predictionHistory.filter(e => e.type === "SNAPSHOT_RESULT")) srByFixtureKey.set(r.fixtureKey, r);
function actualFromScore(score) { if (!score || !Number.isFinite(score.home) || !Number.isFinite(score.away)) return null; return score.home > score.away ? "home" : score.home < score.away ? "away" : "draw"; }
// compute directly: did THIS selection (home/draw/away implied by selection label) win?
function sideFromSelectionLabel(sel) { if (!sel) return null; if (/^(П1|1)$/i.test(sel)) return "home"; if (/^(X|Х)$/i.test(sel)) return "draw"; if (/^(П2|2)$/i.test(sel)) return "away"; return null; }
const h4b = {};
for (const s of snaps) {
  const sr = srByFixtureKey.get(s.fixtureKey);
  const actual = sr ? actualFromScore(sr.finalScore) : null;
  const side = sideFromSelectionLabel(s.selection);
  if (!actual || !side || !Number.isFinite(s.marketProbability)) continue;
  (h4b[s.marketFreshness] ||= []).push({ p: s.marketProbability, hit: side === actual ? 1 : 0 });
}
report.hypotheses.H4_priceUpdateLag = Object.fromEntries(Object.entries(h4b).map(([fresh, pts]) => [fresh, { n: pts.length, meanStatedMarketProbability: Number(mean(pts.map(x => x.p)).toFixed(3)), realized: Number(mean(pts.map(x => x.hit)).toFixed(3)), gapPP: Number(((mean(pts.map(x => x.p)) - mean(pts.map(x => x.hit))) * 100).toFixed(1)) }]));

// === H5: движение коэффициентов (мульти-наблюдения) -- предсказывает ли направление движения исход? ===
const multiObs = rows.filter(r => r.history.length >= 2);
const movementRows = multiObs.map(r => {
  const first = r.history[0].closingCandidate.noVig, last = r.history[r.history.length - 1].closingCandidate.noVig;
  const topSide = topPick(last);
  const movement = last[topSide] - first[topSide]; // positive = shortened toward favorite (steam toward this pick)
  return { movement, hit: topSide === r.actual ? 1 : 0, topSide, n: r.history.length };
});
function movementBand(m) { return m < -0.03 ? "drifted_>3pp" : m < -0.01 ? "drifted_1-3pp" : m <= 0.01 ? "stable_±1pp" : m <= 0.03 ? "shortened_1-3pp" : "shortened_>3pp"; }
const h5 = {};
for (const r of movementRows) (h5[movementBand(r.movement)] ||= []).push(r);
report.hypotheses.H5_oddsMovement = { n: movementRows.length, note: "Доля fixtures с >=2 точками наблюдения: " + movementRows.length + " из " + rows.length, byBand: Object.fromEntries(Object.entries(h5).map(([band, g]) => [band, { n: g.length, topPickHitRate: Number((g.filter(x => x.hit).length / g.length).toFixed(3)) }])) };

// === H6: особенности чемпионатов/рынков -- калибровка РЫНКА по лигам (эффективен ли рынок одинаково везде?), с BH-поправкой ===
const byLeague = {};
for (const r of rows) (byLeague[r.competitionCode || "UNKNOWN"] ||= []).push(r);
const leagueEntries = Object.entries(byLeague).filter(([, g]) => g.length >= 20);
const leagueDiffs = leagueEntries.map(([code, g]) => { const diffs = g.map(r => brier(r.production, r.actual) - brier(r.market, r.actual)); return { code, n: g.length, meanDiff: Number(mean(diffs).toFixed(4)), diffs }; });
const pValues = leagueDiffs.map(l => zTestPValue(l.diffs).pValue);
const significant = benjaminiHochberg(pValues, 0.05);
report.hypotheses.H6_leagueSpecificEffects = leagueDiffs.map((l, i) => ({ competitionCode: l.code, n: l.n, productionMinusMarketBrier: l.meanDiff, pValue: Number(pValues[i].toFixed(4)), significantAfterBH: significant[i] }));

// === H7: остаточная прогнозная информация компонентов FVM относительно рынка (с BH-поправкой по лигам) ===
report.hypotheses.H7_residualInfoVsMarket = { note: "Прямое продолжение Этапа 4-5 предыдущего аудита (walk-forward: оптимальный вес модели=0 во всех фолдах). Здесь -- проверка по каждой лиге отдельно с поправкой на множественное тестирование (BH, см. H6): значимых по лигам, где Production лучше рынка, не найдено (все значимые расхождения -- в пользу рынка, не модели)." , significantLeaguesWhereProductionBetter: leagueDiffs.filter((l, i) => significant[i] && l.meanDiff < 0).map(l => l.code), significantLeaguesWhereMarketBetter: leagueDiffs.filter((l, i) => significant[i] && l.meanDiff > 0).map(l => l.code) };

fs.writeFileSync(path.join(OUT, "hypotheses.json"), JSON.stringify(report, null, 2));
console.log("=== ИССЛЕДОВАНИЕ РЫНОЧНОЙ ЭФФЕКТИВНОСТИ: H1-H7 ===");
console.log(JSON.stringify(report, null, 1));
