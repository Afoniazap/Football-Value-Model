import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createMarketCache } from "../src/providers/market/marketCache.js";
import { calculateRisk, marketSpread } from "../src/risk/riskScore.js";
import { bestH2H, isValidDecimalOdds, toDecimalOdds } from "../src/market/oddsMatching.js";

const book = (title, home, draw, away, order = ["H", "D", "A"]) => {
  const byKey = { H: { name: "Home FC", price: home }, D: { name: "Draw", price: draw }, A: { name: "Away FC", price: away } };
  return { title, markets: [{ key: "h2h", outcomes: order.map(key => byKey[key]) }] };
};
const event = bookmakers => ({ home_team: "Home FC", away_team: "Away FC", bookmakers });
const marketFlag = risk => risk.redFlags.some(flag => flag.code === "MARKET_DISAGREEMENT");

// Two bookmakers in close agreement on an ordinary favourite/underdog match.
// Old metric compared favourite vs underdog prices (4.20 - 1.90 = 2.30 > 1.5) and always flagged.
const agreeing = event([book("A", 1.9, 3.4, 4.2), book("B", 1.92, 3.45, 4.1)]);
assert.ok(Math.abs(marketSpread(agreeing) - 0.1) < 1e-9);
assert.equal(marketFlag(calculateRisk({ item: {}, oddsEvent: agreeing })), false);

// Outcome order differs per bookmaker: comparison must be by outcome name, not position.
const reordered = event([book("A", 1.9, 3.4, 4.2), book("B", 1.92, 3.45, 4.1, ["A", "D", "H"])]);
assert.ok(Math.abs(marketSpread(reordered) - 0.1) < 1e-9);

// Real cross-bookmaker disagreement on one outcome still flags (threshold unchanged: 1.5).
const disagreeing = event([book("A", 1.9, 3.4, 4.2), book("B", 1.95, 3.5, 6.0)]);
assert.ok(Math.abs(marketSpread(disagreeing) - 1.8) < 1e-9);
assert.equal(marketFlag(calculateRisk({ item: {}, oddsEvent: disagreeing })), true);

// A single bookmaker cannot disagree with itself.
assert.equal(marketSpread(event([book("A", 1.2, 6.5, 13)])), 0);
assert.equal(marketSpread(null), 0);

// Malformed quotes are ignored by the spread.
assert.ok(Math.abs(marketSpread(event([book("A", 1.9, 3.4, 4.2), book("B", 1.92, 3.45, 4.1), book("C", 0, 3.4, 4.2)])) - 0.1) < 1e-9);

// Duplicate outcome rows inside one bookmaker are not cross-bookmaker disagreement.
const dupBook = { title: "B", markets: [{ key: "h2h", outcomes: [{ name: "Home FC", price: 1.92 }, { name: "Draw", price: 3.45 }, { name: "Away FC", price: 4.1 }, { name: "Away FC", price: 4.15 }] }] };
assert.ok(Math.abs(marketSpread(event([book("A", 1.9, 3.4, 4.2), dupBook])) - 0.05) < 1e-9);
assert.equal(marketSpread(event([dupBook])), 0);
// Books without an h2h market are ignored.
assert.equal(marketSpread(event([book("A", 1.9, 3.4, 4.2), { title: "T", markets: [{ key: "totals", outcomes: [] }] }])), 0);

// Decimal-odds validation.
for (const bad of [0, 1, 0.5, -2, NaN, Infinity, "", " ", "abc", "1.00", true, [2], {}, null, undefined]) assert.equal(isValidDecimalOdds(bad), false, String(bad));
for (const good of [1.01, 2.1, 15, "2.10"]) assert.equal(isValidDecimalOdds(good), true);
assert.equal(toDecimalOdds("2.10"), 2.1);
assert.equal(toDecimalOdds(-150), null);

// bestH2H must never pick a malformed row (old code accepted odds <= 1 and strings).
assert.equal(bestH2H(event([book("A", 1.0, 3.4, 4.2)])), null);
assert.equal(bestH2H(event([book("A", -150, 3.4, 4.2)])), null);
// Backward compatibility: numeric strings are still accepted, but converted to numbers
// (the old code summed them as strings: "2.10"+"3.40"+"3.50").
const fromStrings = bestH2H(event([book("A", "2.10", "3.40", "3.50")]));
assert.deepEqual([fromStrings.home, fromStrings.draw, fromStrings.away], [2.1, 3.4, 3.5]);
assert.equal(bestH2H(event([book("A", "abc", "3.40", "3.50")])), null);
assert.equal(bestH2H(event([{ title: "A", markets: [{ key: "h2h", outcomes: [{ name: "Home FC", price: 2 }, { name: "Draw", price: 3.3 }] }] }])), null);
const valid = bestH2H(event([book("A", 1.9, 3.4, 4.2), book("Broken", 0.5, 30, 1.0)]));
assert.equal(valid.bookmaker, "A");
assert.deepEqual([valid.home, valid.draw, valid.away], [1.9, 3.4, 4.2]);

// Market cache: append-only history is preserved, invalid quotes are not written,
// legacy rows (written by older versions, incl. numeric strings) remain readable.
{
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fvm-stage19-"));
  const runtimeRoot = path.join(tmp, "runtime");
  const cache = createMarketCache(tmp, { runtimeRoot });
  const fixture = { id: 77, home: "Home FC", away: "Away FC", utcDate: "2026-05-01T20:00:00Z" };
  const observedAt = "2026-05-01T12:00:00Z";
  const config = { oddsFreshMinutes: 60, oddsStaleMinutes: 600 };
  const quotesFile = path.join(runtimeRoot, "market", "odds-history.jsonl");
  fs.mkdirSync(path.dirname(quotesFile), { recursive: true });
  const legacy = { fixtureId: 77, kickoff: fixture.utcDate, market: "h2h", selection: "П1", selectionKey: "home", line: "1X2", bookmaker: "Legacy", odds: "2.05", source: "the-odds-api", observedAt, revision: 1 };
  fs.writeFileSync(quotesFile, [
    { ...legacy, quoteId: "77:h2h:П1:Legacy:1X2" },
    { ...legacy, selection: "X", selectionKey: "draw", odds: "3.30", quoteId: "77:h2h:X:Legacy:1X2" },
    { ...legacy, selection: "П2", selectionKey: "away", odds: "3.90", quoteId: "77:h2h:П2:Legacy:1X2" }
  ].map(row => JSON.stringify(row)).join("\n") + "\n");
  const before = fs.readFileSync(quotesFile, "utf8");
  const rows = cache.appendFixtureOdds({
    fixture,
    oddsEvent: event([book("Good", 1.9, 3.4, 4.2), book("Broken", 0, 3.4, 1)]),
    source: "the-odds-api",
    observedAt,
    matchingConfidence: 1,
    revisionThreshold: 0.01
  });
  assert.deepEqual(rows.map(row => `${row.bookmaker}:${row.selectionKey}:${row.odds}`), ["Good:home:1.9", "Good:draw:3.4", "Good:away:4.2", "Broken:draw:3.4"]);
  const after = fs.readFileSync(quotesFile, "utf8");
  assert.ok(after.startsWith(before), "history must stay append-only");
  const cached = cache.cachedEventForFixture(fixture, "2026-05-01T12:30:00Z", config);
  assert.equal(cached.bookmakers.length, 3);
  const pick = bestH2H(cached);
  assert.equal(pick.bookmaker, "Good");
  // Legacy string row is still a usable bookmaker, converted to numbers.
  assert.deepEqual(Object.values(bestH2H({ ...cached, bookmakers: cached.bookmakers.filter(b => b.title === "Legacy") })).slice(1), [2.05, 3.3, 3.9]);
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log("Market odds validation tests OK: cross-bookmaker spread is per outcome and malformed odds are rejected.");
