// FVM — общие функции для аудита реальной истории (data/statistics/*.jsonl
// из FVM-Audit). Только чтение. Ничего не меняет в production.

import fs from "node:fs";

export function readJsonl(file) {
  return fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean).map((line, i) => {
    try { return JSON.parse(line); } catch (err) { throw new Error(`${file}:${i + 1}: ${err.message}`); }
  });
}

export function byType(events) {
  const out = {};
  for (const e of events) (out[e.type] ||= []).push(e);
  return out;
}

export function mean(values) {
  const v = values.filter(Number.isFinite);
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
}

export function fieldCoverage(events, field) {
  const present = events.filter(e => e[field] !== undefined && e[field] !== null).length;
  return { present, total: events.length, share: events.length ? present / events.length : null };
}

export function daysAgo(iso, now) {
  return (now.getTime() - new Date(iso).getTime()) / 86400000;
}

export function periodFilter(events, dateField, now, days) {
  if (days === null) return events; // full history
  return events.filter(e => {
    const d = daysAgo(e[dateField], now);
    return Number.isFinite(d) && d >= 0 && d <= days;
  });
}

export const SIDES = ["home", "draw", "away"];
export function brier(p, actual) { return SIDES.reduce((s, k) => s + (p[k] - (k === actual ? 1 : 0)) ** 2, 0); }
export function logLoss(p, actual) { return -Math.log(Math.max(1e-12, p[actual])); }

// Expected Calibration Error (Guo et al. 2017), 10 equal-width bins on the
// model's own top-pick probability. Standard, unprotected statistic.
export function expectedCalibrationError(rows, { bins = 10 } = {}) {
  const buckets = Array.from({ length: bins }, () => ({ sum: 0, correct: 0, n: 0 }));
  for (const r of rows) {
    const probs = SIDES.map(k => r.probability[k]);
    const top = Math.max(...probs);
    const topKey = SIDES[probs.indexOf(top)];
    const idx = Math.min(bins - 1, Math.floor(top * bins));
    buckets[idx].sum += top; buckets[idx].n += 1;
    if (topKey === r.actual) buckets[idx].correct += 1;
  }
  const total = rows.length;
  let ece = 0;
  const detail = buckets.map((b, i) => {
    if (!b.n) return { bin: i, n: 0, meanConfidence: null, accuracy: null };
    const meanConfidence = b.sum / b.n, accuracy = b.correct / b.n;
    ece += (b.n / total) * Math.abs(meanConfidence - accuracy);
    return { bin: i, n: b.n, meanConfidence, accuracy };
  });
  return { ece, bins: detail, n: total };
}

// Moving-block bootstrap (Kuensch 1989) CI for the mean of a series,
// preserving temporal dependence instead of assuming i.i.d. Deterministic
// (mulberry32), reproducible.
function mulberry32(seed) {
  return function rand() {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export function blockBootstrapCI(diffs, { blockSize = 10, iterations = 2000, confidence = 0.95, seed = 42 } = {}) {
  const valid = diffs.filter(Number.isFinite);
  const n = valid.length;
  if (n < blockSize) return { ci: null, pointEstimate: n ? valid.reduce((a, b) => a + b, 0) / n : null, n, blockSize, note: "n < blockSize — недостаточно данных для блочного бутстрэпа" };
  const pointEstimate = valid.reduce((a, b) => a + b, 0) / n;
  const rand = mulberry32(seed);
  const numBlocks = Math.ceil(n / blockSize);
  const means = [];
  for (let iter = 0; iter < iterations; iter += 1) {
    const sample = [];
    for (let b = 0; b < numBlocks && sample.length < n; b += 1) {
      const start = Math.floor(rand() * (n - blockSize + 1));
      for (let k = 0; k < blockSize && sample.length < n; k += 1) sample.push(valid[start + k]);
    }
    means.push(sample.reduce((a, b) => a + b, 0) / sample.length);
  }
  means.sort((a, b) => a - b);
  const alpha = (1 - confidence) / 2;
  const lower = means[Math.max(0, Math.floor(alpha * iterations))];
  const upper = means[Math.min(iterations - 1, Math.ceil((1 - alpha) * iterations) - 1)];
  return { ci: { lower, upper }, pointEstimate, n, blockSize, iterations, confidence, excludesZero: lower > 0 || upper < 0 };
}

// Max drawdown / max losing streak over an ORDERED (by time) series of
// per-bet profit units.
export function drawdownAndStreak(orderedProfits) {
  let equity = 0, peak = 0, maxDrawdown = 0, streak = 0, maxStreak = 0;
  for (const p of orderedProfits) {
    equity += p;
    if (equity > peak) peak = equity;
    const dd = peak - equity;
    if (dd > maxDrawdown) maxDrawdown = dd;
    if (p < 0) { streak += 1; if (streak > maxStreak) maxStreak = streak; } else streak = 0;
  }
  return { maxDrawdownUnits: maxDrawdown, maxLosingStreak: maxStreak, finalEquity: equity };
}
