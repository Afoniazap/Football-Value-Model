import assert from "node:assert/strict";
import { calculateRisk, marketSpread } from "../src/risk/riskScore.js";
import { bestH2H, isValidDecimalOdds } from "../src/market/oddsMatching.js";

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

// Decimal-odds validation.
for (const bad of [0, 1, 0.5, -2, NaN, Infinity, "2.10", null, undefined]) assert.equal(isValidDecimalOdds(bad), false, String(bad));
for (const good of [1.01, 2.1, 15]) assert.equal(isValidDecimalOdds(good), true);

// bestH2H must never pick a malformed row (old code accepted odds <= 1 and strings).
assert.equal(bestH2H(event([book("A", 1.0, 3.4, 4.2)])), null);
assert.equal(bestH2H(event([book("A", -150, 3.4, 4.2)])), null);
assert.equal(bestH2H(event([book("A", "2.10", "3.40", "3.50")])), null);
const valid = bestH2H(event([book("A", 1.9, 3.4, 4.2), book("Broken", 0.5, 30, 1.0)]));
assert.equal(valid.bookmaker, "A");
assert.deepEqual([valid.home, valid.draw, valid.away], [1.9, 3.4, 4.2]);

console.log("Stage 19 tests OK: cross-bookmaker spread is per outcome and malformed odds are rejected.");
