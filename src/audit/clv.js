import { removeMargin } from "../market/margin.js";

function selectionKey(selection) {
  const value = String(selection || "").toLowerCase();
  if (["п1", "p1", "home", "1"].includes(value)) return "home";
  if (["x", "draw"].includes(value)) return "draw";
  if (["п2", "p2", "away", "2"].includes(value)) return "away";
  return null;
}

export const CLV_VERSION = 2;

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const value = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return Math.round(value * 1000) / 1000;
}

function closingForSelection({ signal, marketQuotes, selection, closingWindowMinutes }) {
  const kickoff = new Date(signal.kickoff).getTime();
  const wanted = selectionKey(selection);
  const inWindow = (marketQuotes || [])
    .filter(row => row.fixtureId === signal.fixtureId)
    .filter(row => row.market === signal.market)
    .filter(row => wanted && selectionKey(row.selectionKey ?? row.selection) === wanted)
    .filter(row => Number.isFinite(Number(row.odds)) && Number(row.odds) > 1)
    .filter(row => new Date(row.observedAt).getTime() < kickoff)
    .map(row => ({
      ...row,
      ageBeforeKickoffMinutes: (kickoff - new Date(row.observedAt).getTime()) / 60_000
    }))
    .filter(row => row.ageBeforeKickoffMinutes <= closingWindowMinutes)
    .sort((a, b) => new Date(b.observedAt) - new Date(a.observedAt));

  // Latest in-window quote per bookmaker.
  const byBook = new Map();
  for (const row of inWindow) if (!byBook.has(row.bookmaker)) byBook.set(row.bookmaker, row);
  const rows = [...byBook.values()];
  if (!rows.length) return null;
  if (rows.length === 1) return rows[0];

  // Owner decision 2026-12-14: official prices are the market median, so the
  // closing price is the median of the bookmakers' closing quotes too.
  const sources = [...new Set(rows.map(row => row.source))];
  const latest = rows[0];
  return {
    fixtureId: signal.fixtureId,
    market: signal.market,
    selection: latest.selection,
    odds: median(rows.map(row => Number(row.odds))),
    observedAt: latest.observedAt,
    ageBeforeKickoffMinutes: Math.max(...rows.map(row => row.ageBeforeKickoffMinutes)),
    source: sources.length === 1 ? sources[0] : "MIXED",
    bookmaker: `Медиана рынка (${rows.length})`,
    consensus: { method: "median", books: rows.length }
  };
}

export function findClosingQuote({ signal, marketQuotes, closingWindowMinutes = 30 }) {
  return closingForSelection({ signal, marketQuotes, selection: signal.selection, closingWindowMinutes });
}

// Closing prices for all three 1X2 outcomes (needed for probability CLV).
export function findClosingOdds({ signal, marketQuotes, closingWindowMinutes = 30 }) {
  const out = {};
  for (const key of ["home", "draw", "away"]) {
    const row = closingForSelection({ signal, marketQuotes, selection: key, closingWindowMinutes });
    if (!row) return null;
    out[key] = Number(row.odds);
  }
  return out;
}

export function clvQuality(signal, closing) {
  if (!closing) return "N/A";
  if (closing.ageBeforeKickoffMinutes <= 30 && closing.source === signal.marketSource) return "HIGH";
  if (closing.ageBeforeKickoffMinutes <= 60) return "MEDIUM";
  return "LOW";
}

export function calculateClv({ signal, closing, allClosingOdds = null }) {
  if (!signal || !closing) {
    return {
      clvVersion: CLV_VERSION,
      oddsClv: null,
      probabilityClv: null,
      quality: "N/A",
      reason: "No suitable closing odds"
    };
  }

  // CLV v2 (owner decision 2026-12-14): positive = we beat the closing line.
  // Issue 2.00, close 1.90 -> +5.26%. (v1 was closing/issue - 1, inverted.)
  const oddsClv = (Number(signal.officialOdds) / Number(closing.odds)) - 1;
  const key = selectionKey(signal.selection);
  let probabilityClv = null;
  if (key && allClosingOdds?.home && allClosingOdds?.draw && allClosingOdds?.away) {
    const closingNoVig = removeMargin(allClosingOdds);
    probabilityClv = closingNoVig[key] - (1 / Number(signal.officialOdds));
  }

  return {
    clvVersion: CLV_VERSION,
    issueOdds: signal.officialOdds,
    closingOdds: closing.odds,
    issueObservedAt: signal.marketObservedAt,
    closingObservedAt: closing.observedAt,
    closingAgeBeforeKickoffMinutes: closing.ageBeforeKickoffMinutes,
    oddsClv,
    probabilityClv,
    marketSource: closing.source,
    bookmakerConsistency: closing.bookmaker === signal.officialBookmaker,
    quality: clvQuality(signal, closing)
  };
}
