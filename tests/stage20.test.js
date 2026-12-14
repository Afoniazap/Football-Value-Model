import assert from "node:assert/strict";
import {
  buildModel,
  buildEarlySeasonModel,
  earlySeasonWeight,
  leagueMeanPointsPerGame,
  EARLY_SEASON_FULL_TRUST_GAMES
} from "../src/model/probability.js";
import { buildShadowComparison, buildEarlySeasonShadow } from "../src/shadow/comparison.js";
import { applyShadowDisagreementGate } from "../src/shadow/gate.js";
import { scoreFinishedShadow, shadowSummary } from "../src/shadow/scoring.js";

const config = { minEdgePercent: 4, minDataQuality: 65 };
const fixture = { id: "f1", homeId: 1, awayId: 2, home: "Leaders", away: "Bottom" };

function match(id, date, homeId, awayId, hg, ag) {
  return {
    id, utcDate: date, status: "FINISHED",
    homeTeam: { id: homeId }, awayTeam: { id: awayId },
    score: { fullTime: { home: hg, away: ag } }
  };
}

// Team 1 won every game by 2+, team 2 lost every game, over `games` rounds.
function lopsidedContext(games) {
  const matches = [];
  for (let i = 0; i < games; i += 1) {
    const day = String(i + 1).padStart(2, "0");
    matches.push(match(`a${i}`, `2026-08-${day}T15:00:00Z`, 1, 10 + i, 3, 1));
    matches.push(match(`b${i}`, `2026-08-${day}T18:00:00Z`, 30 + i, 2, 2, 0));
  }
  const others = Array.from({ length: 16 }, (_, k) => ({
    team: { id: 100 + k }, playedGames: games, points: Math.round(games * 1.4),
    goalDifference: 0, goalsFor: games, goalsAgainst: games
  }));
  return {
    matches,
    standings: { standings: [{ type: "TOTAL", table: [
      { team: { id: 1 }, playedGames: games, points: games * 3, goalDifference: games * 2, goalsFor: games * 3, goalsAgainst: games },
      { team: { id: 2 }, playedGames: games, points: 0, goalDifference: -games * 2, goalsFor: 0, goalsAgainst: games * 2 },
      ...others
    ] }] }
  };
}

const sum = m => m.home + m.draw + m.away;

// Weight ramps linearly and caps at 1.
assert.equal(earlySeasonWeight(0), 0);
assert.equal(earlySeasonWeight(5), 0.5);
assert.equal(earlySeasonWeight(EARLY_SEASON_FULL_TRUST_GAMES), 1);
assert.equal(earlySeasonWeight(30), 1);
assert.equal(leagueMeanPointsPerGame(null), 1.37);

// Early season: shrunk model is less extreme than production, still a valid distribution.
for (const games of [3, 5, 8]) {
  const ctx = lopsidedContext(games);
  const prod = buildModel(fixture, ctx).model;
  const early = buildEarlySeasonModel(fixture, ctx).model;
  assert.ok(prod && early);
  assert.ok(Math.abs(sum(early) - 1) < 1e-12);
  assert.ok(early.home < prod.home, `games=${games}: shrunk ${early.home} should be below ${prod.home}`);
  assert.ok(early.away > prod.away);
}
const five = lopsidedContext(5);
assert.ok(buildModel(fixture, five).model.home > 0.98, "production is overconfident at 5 games");
assert.ok(buildEarlySeasonModel(fixture, five).model.home < 0.95, "shrinkage pulls 5-game case below 95%");

// From the full-trust game count on, the shadow model equals production exactly.
const mid = lopsidedContext(12);
const prodMid = buildModel(fixture, mid).model;
const earlyMid = buildEarlySeasonModel(fixture, mid).model;
assert.equal(earlyMid.home, prodMid.home);
assert.equal(earlyMid.draw, prodMid.draw);
assert.equal(earlyMid.away, prodMid.away);

// Production buildModel() output is untouched by this stage (no shrinkage fields).
assert.equal(buildModel(fixture, five).model.shrinkage, undefined);

// Insufficient data -> N/A, same rule as production.
assert.equal(buildEarlySeasonModel(fixture, lopsidedContext(2)).model, null);

// Shadow comparison carries the early-season block, gate and challenger are unaffected.
const oddsEvent = {
  home_team: "Leaders", away_team: "Bottom",
  bookmakers: [{ title: "Book", markets: [{ key: "h2h", outcomes: [
    { name: "Leaders", price: 1.4 }, { name: "Draw", price: 4.6 }, { name: "Bottom", price: 8.0 }
  ] }] }]
};
const baseline = { ...buildModel(fixture, five), category: "value" };
const shadow = buildShadowComparison({ fixture, context: five, baseline, oddsEvent, config, providerHealth: {} });
assert.equal(shadow.earlySeason.status, "OK");
assert.equal(shadow.earlySeason.shrinkageActive, true);
assert.equal(shadow.earlySeason.weight, 0.5);
assert.ok(shadow.earlySeason.market.candidates.length === 3);
assert.ok(["value", "near", "rejected"].includes(shadow.earlySeason.shadowCategory));

const shadowWithout = { ...shadow };
delete shadowWithout.earlySeason;
const risk = { score: 80, level: "LOW", reasons: [] };
assert.deepEqual(
  applyShadowDisagreementGate({ item: baseline, shadow, risk, config }),
  applyShadowDisagreementGate({ item: baseline, shadow: shadowWithout, risk, config }),
  "early-season shadow must not influence the disagreement gate"
);

const direct = buildEarlySeasonShadow(fixture, five, baseline, null, config);
assert.equal(direct.market.status, "N/A");

// Scoring includes the shrunk model only when it was logged.
const record = {
  fixtureId: "f1",
  baselineProbability: { home: 0.99, draw: 0.007, away: 0.003 },
  challengerProbability: { home: 0.7, draw: 0.2, away: 0.1 },
  earlySeasonProbability: { home: 0.9, draw: 0.07, away: 0.03 },
  earlySeasonWeight: 0.5
};
const scored = scoreFinishedShadow(record, "away");
assert.ok(scored.earlySeasonBrier < scored.baselineBrier);
assert.equal(scoreFinishedShadow({ ...record, earlySeasonProbability: undefined }, "away").earlySeasonBrier, undefined);
const summary = shadowSummary([{ ...record, actualResult: "home" }]);
assert.equal(summary.earlySeason.sampleSize, 1);
assert.ok(summary.earlySeason.shrunk.brier !== null);

console.log("Stage 20 tests OK: early-season shrinkage in shadow only, production model and gate unchanged.");
