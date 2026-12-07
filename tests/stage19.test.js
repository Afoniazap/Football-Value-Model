import assert from "node:assert/strict";
import { betKey } from "../src/providers/market/secondaryOdds.js";
import { marketKey } from "../src/providers/market/oddsApiIo.js";
import { bestH2H } from "../src/market/oddsMatching.js";
import { cumulativeStatistics } from "../src/audit/statistics.js";
import { calculateTelegramPerformance } from "../src/context/telegramPerformance.js";

function testApiFootballBetKeyFullTimeOnly() {
  assert.equal(betKey("Match Winner"), "h2h");
  assert.equal(betKey("Goals Over/Under"), "totals");
  assert.equal(betKey("Asian Handicap"), "spreads");
  for (const name of [
    "Goals Over/Under First Half",
    "Goals Over/Under - Second Half",
    "Asian Handicap First Half",
    "Total - Home",
    "Home Team Total Goals(1st Half)",
    "First Half Winner"
  ]) {
    assert.equal(betKey(name), null, name);
  }
}

function testOddsApiIoMarketKeyFullTimeOnly() {
  assert.equal(marketKey("ML"), "h2h");
  assert.equal(marketKey("Spread"), "spreads");
  assert.equal(marketKey("Totals"), "totals");
  for (const name of ["Spread HT", "Totals HT", "European Handicap", "Asian Handicap First Half"]) {
    assert.equal(marketKey(name), null, name);
  }
}

function h2hBook(title, home, draw, away) {
  return {
    title,
    markets: [{ key: "h2h", outcomes: [
      { name: "A", price: home }, { name: "Draw", price: draw }, { name: "B", price: away }
    ] }]
  };
}

function testBestH2HRejectsInvalidPrices() {
  const event = {
    home_team: "A",
    away_team: "B",
    bookmakers: [
      h2hBook("Broken", 1.0, 3.2, 99),
      h2hBook("StringPrices", "2.10", "3.30", "3.40"),
      h2hBook("NaN", 2.2, Number.NaN, 3.6),
      h2hBook("Good", 2.05, 3.25, 3.5)
    ]
  };
  const best = bestH2H(event);
  // Strings are coerced to numbers (sum 8.8) rather than concatenated, and
  // the 1.0 / NaN rows are skipped.
  assert.equal(best.bookmaker, "StringPrices");
  assert.equal(typeof best.home, "number");
  assert.equal(best.home + best.draw + best.away, 2.1 + 3.3 + 3.4);
  assert.equal(bestH2H({ home_team: "A", away_team: "B", bookmakers: [h2hBook("Zero", 0, 3, 3)] }), null);
}

function testOddsBandBelow150() {
  const stats = cumulativeStatistics({
    signals: [{ signalId: "s1", officialOdds: 1.35 }, { signalId: "s2", officialOdds: 1.6 }],
    settlements: [],
    shadowResults: []
  });
  assert.equal(stats.byOddsBand["<1.50"].officialBets, 1);
  assert.equal(stats.byOddsBand["1.50-1.79"].officialBets, 1);
}

function testTelegramPerformanceUnbiased() {
  const perf = calculateTelegramPerformance([
    { pick: { odds: 2 }, independentlyVerified: true, outcome: "WIN", clv: 0.04 },
    { pick: { odds: null }, independentlyVerified: true, outcome: "LOSS", clv: null },
    { pick: { odds: null }, independentlyVerified: true, outcome: "WIN" },
    { pick: { odds: 2 }, independentlyVerified: true, outcome: "LOSS", clv: 0.02 }
  ]);
  // Only priced picks: (+1 - 1) / 2 = 0. Previously (+1 - 1 - 1) / 3.
  assert.equal(perf.roi, 0);
  // Missing CLV is excluded, not averaged as 0.
  assert.ok(Math.abs(perf.clv - 0.03) < 1e-12);
  assert.equal(perf.wins, 2);
  assert.equal(perf.losses, 2);
}

testApiFootballBetKeyFullTimeOnly();
testOddsApiIoMarketKeyFullTimeOnly();
testBestH2HRejectsInvalidPrices();
testOddsBandBelow150();
testTelegramPerformanceUnbiased();
console.log("Stage 19 tests OK: full-time market keys, h2h price validation, odds bands, telegram ROI/CLV.");
