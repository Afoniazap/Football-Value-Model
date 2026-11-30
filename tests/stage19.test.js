import assert from "node:assert/strict";
import { regulationScore, withRegulationFullTime } from "../src/providers/footballDataScore.js";
import { normalizeFinishedResult } from "../src/providers/results/footballDataResults.js";
import { normalizeFinishedMatch } from "../src/historical/normalize.js";
import { fetchCompetitionContext } from "../src/providers/footballData.js";
import { settleSignal } from "../src/audit/settlement.js";

// football-data v4 shapes.
const regular = {
  id: 1, status: "FINISHED", utcDate: "2026-03-01T20:00:00Z",
  homeTeam: { id: 10, name: "A" }, awayTeam: { id: 20, name: "B" },
  score: { duration: "REGULAR", fullTime: { home: 2, away: 1 }, halfTime: { home: 1, away: 0 } }
};
const extraTime = {
  ...regular, id: 2,
  score: { duration: "EXTRA_TIME", fullTime: { home: 2, away: 1 }, regularTime: { home: 1, away: 1 }, extraTime: { home: 1, away: 0 } }
};
const shootout = {
  ...regular, id: 3,
  score: { duration: "PENALTY_SHOOTOUT", fullTime: { home: 5, away: 4 }, regularTime: { home: 1, away: 1 }, extraTime: { home: 0, away: 0 }, penalties: { home: 4, away: 3 } }
};
const shootoutMissingRegular = {
  ...regular, id: 4,
  score: { duration: "PENALTY_SHOOTOUT", fullTime: { home: 5, away: 4 } }
};
const legacyNoDuration = { ...regular, id: 5, score: { fullTime: { home: 0, away: 0 } } };
const nullScore = { ...regular, id: 6, score: { duration: "REGULAR", fullTime: { home: null, away: null } } };

assert.deepEqual(regulationScore(regular), { home: 2, away: 1, duration: "REGULAR", source: "fullTime" });
assert.deepEqual(regulationScore(extraTime), { home: 1, away: 1, duration: "EXTRA_TIME", source: "regularTime" });
assert.deepEqual(regulationScore(shootout), { home: 1, away: 1, duration: "PENALTY_SHOOTOUT", source: "regularTime" });
assert.equal(regulationScore(shootoutMissingRegular), null, "unknown regulation score must stay unavailable");
assert.deepEqual(regulationScore(legacyNoDuration), { home: 0, away: 0, duration: "REGULAR", source: "fullTime" });
assert.equal(regulationScore(nullScore), null, "null scores must not become 0-0");

// Settlement input: a 1-1 after 90' won on penalties is a DRAW for 1X2 and 2 goals for totals.
const settled = normalizeFinishedResult(shootout);
assert.equal(settled.result, "D");
assert.equal(settled.homeGoals + settled.awayGoals, 2);
assert.equal(settled.scoreBasis, "REGULATION");
assert.equal(normalizeFinishedResult(shootoutMissingRegular), null);
assert.equal(normalizeFinishedResult(extraTime).result, "D");
assert.equal(normalizeFinishedResult(regular).result, "H");

// Grading the same signal: before the fix fullTime 5-4 would grade "home" as WIN and over 2.5 as WIN.
const draw = settleSignal({ market: "h2h", selection: "draw", officialOdds: 3.4, line: null }, settled);
assert.equal(draw.status, "WIN");
const home = settleSignal({ market: "h2h", selection: "home", officialOdds: 2.1, line: null }, settled);
assert.equal(home.status, "LOSS");

// Historical/backtest normalization.
assert.equal(normalizeFinishedMatch(shootout).result, "D");
assert.equal(normalizeFinishedMatch(extraTime).homeGoals, 1);
assert.equal(normalizeFinishedMatch(shootoutMissingRegular), null);

// Context features.
const ctxMatch = withRegulationFullTime(shootout);
assert.deepEqual(ctxMatch.score.fullTime, { home: 1, away: 1 });
assert.deepEqual(ctxMatch.score.fullTimeIncludingExtra, { home: 5, away: 4 });
assert.equal(withRegulationFullTime(regular), regular);

const request = async url => {
  if (String(url).includes("/standings")) return { season: { startDate: "2025-08-01" }, standings: [] };
  return { matches: [regular, extraTime, shootout, shootoutMissingRegular] };
};
const context = await fetchCompetitionContext({ request, token: "x", code: "CL" });
assert.equal(context.data.matches.length, 3);
assert.equal(context.meta.droppedNoRegulationScore, 1);
assert.deepEqual(context.data.matches.find(m => m.id === 3).score.fullTime, { home: 1, away: 1 });

console.log("Stage 19 tests OK: football-data regulation (90') scores for settlement, backtest and features.");
