import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { gradeMarket, goalCount, settleSignal } from "../src/audit/settlement.js";
import { fetchFinishedResults } from "../src/providers/results/footballDataResults.js";
import { createHistoryStore } from "../src/storage/history.js";
import { bestH2H } from "../src/market/oddsMatching.js";
import { formLambdaFactors } from "../src/model/challenger/formAdjustment.js";

function testMissingScoreNeverGradesAsZeroZero() {
  for (const [homeGoals, awayGoals] of [[null, null], [undefined, undefined], ["", ""], [null, 1], ["x", 0], [1.5, 0], [-1, 0]]) {
    assert.equal(gradeMarket({ market: "h2h", selection: "X", homeGoals, awayGoals }), "UNSETTLED");
    assert.equal(gradeMarket({ market: "totals", selection: "Under", line: 2.5, homeGoals, awayGoals }), "UNSETTLED");
    assert.equal(gradeMarket({ market: "ah", selection: "home", line: 0.5, homeGoals, awayGoals }), "UNSETTLED");
  }
  // Real scores, including numeric strings and genuine 0:0, still settle.
  assert.equal(gradeMarket({ market: "h2h", selection: "X", homeGoals: 0, awayGoals: 0 }), "WIN");
  assert.equal(gradeMarket({ market: "h2h", selection: "home", homeGoals: "2", awayGoals: "1" }), "WIN");
  assert.equal(gradeMarket({ market: "totals", selection: "Under", line: 2.5, homeGoals: 0, awayGoals: 0 }), "WIN");
  assert.equal(goalCount(0), 0);
  assert.equal(goalCount(null), null);
  assert.equal(settleSignal({ market: "h2h", selection: "X", officialOdds: 3.2 }, { homeGoals: null, awayGoals: null }).status, "UNSETTLED");
}

async function testResultNormalizerDropsNullScores() {
  const request = async () => ({
    matches: [
      { id: 1, status: "FINISHED", score: { fullTime: { home: null, away: null } } },
      { id: 2, status: "FINISHED", score: { fullTime: { home: 0, away: 0 } } },
      { id: 3, status: "FINISHED", score: { fullTime: { home: 2, away: null } } }
    ]
  });
  const result = await fetchFinishedResults({ request, token: "t", dateFrom: "2026-01-01", dateTo: "2026-01-02" });
  assert.deepEqual(result.data.map(row => row.fixtureId), ["2"]);
  assert.equal(result.data[0].result, "D");
}

function testUnsettledIsNotPersistedAndRealSettlementFollows() {
  const store = createHistoryStore(fs.mkdtempSync(path.join(os.tmpdir(), "fvm-stage19-")));
  store.appendOfficialValueSignals({
    analysisId: "analysis-1",
    analysedAt: "2026-01-10T11:45:00Z",
    modelVersion: "fvm-v1-clean",
    items: [{
      id: "fixture-1", competition: "L", utcDate: "2026-01-10T12:00:00Z", home: "A", away: "B",
      category: "value", bookmaker: "BookA", confidence: 74, dataQuality: 80,
      candidate: { side: "X", key: "draw", probability: 0.33, fairOdds: 3.03, odds: 3.4, edge: 4.2, ev: 12.2 },
      model: { home: 0.4, draw: 0.33, away: 0.27 },
      diagnostics: { market: { source: "odds.primary", freshness: "FRESH", observedAt: "2026-01-10T11:40:00Z" }, dataQualityV2: { scoreNormalized: 82 }, risk: { score: 18, redFlags: [] } }
    }]
  });
  const signal = store.readOfficialSignals()[0];
  assert.ok(signal);
  const missing = store.settleOfficialSignal({ signalId: signal.signalId, result: { homeGoals: null, awayGoals: null }, settledAt: "2026-01-10T15:00:00Z" });
  assert.equal(missing, null);
  assert.equal(store.readSettlements().length, 0);
  const real = store.settleOfficialSignal({ signalId: signal.signalId, result: { homeGoals: 1, awayGoals: 2, result: "A" }, settledAt: "2026-01-10T16:00:00Z" });
  assert.equal(real.status, "LOSS");
  assert.equal(store.readSettlements().length, 1);
}

function match(id, utcDate, homeId, awayId, home, away) {
  return { id, utcDate, homeTeam: { id: homeId }, awayTeam: { id: awayId }, score: { fullTime: { home, away } } };
}

function testFormTreatsZeroPointsAsZeroNotNeutral() {
  const winsVsLosses = [];
  const winsVsDraws = [];
  for (let i = 0; i < 6; i += 1) {
    const day = String(i + 1).padStart(2, "0");
    const win = match(i, `2026-01-${day}T12:00:00Z`, 1, 10 + i, 3, 0);
    winsVsLosses.push(win, match(100 + i, `2026-01-${day}T15:00:00Z`, 2, 20 + i, 0, 1));
    winsVsDraws.push(win, match(100 + i, `2026-01-${day}T15:00:00Z`, 2, 20 + i, 1, 1));
  }
  const fixture = { homeId: 1, awayId: 2 };
  const vsLosses = formLambdaFactors({ matches: winsVsLosses }, fixture);
  const vsDraws = formLambdaFactors({ matches: winsVsDraws }, fixture);
  assert.equal(vsLosses.away.pointsPerGame, 0);
  assert.equal(vsLosses.effect, 0.08); // (3-0)/3*0.06 + (3-(-1))/4*0.03 = 0.09, capped at 0.08
  assert.ok(vsLosses.effect > vsDraws.effect, "an all-loss opponent must look weaker than an all-draw opponent");
  // No games at all still yields the neutral (zero) effect.
  const empty = formLambdaFactors({ matches: [] }, fixture);
  assert.equal(empty.effect, 0);
}

function testBestH2HSkipsInvalidPrices() {
  const book = (title, home, draw, away) => ({ title, markets: [{ key: "h2h", outcomes: [{ name: "A", price: home }, { name: "Draw", price: draw }, { name: "B", price: away }] }] });
  const event = { home_team: "A", away_team: "B", bookmakers: [book("Broken", 1.0, 9.5, 12), book("Zero", 0, 3.4, 3.1), book("Real", 2.1, 3.4, 3.6)] };
  assert.equal(bestH2H(event).bookmaker, "Real");
  assert.equal(bestH2H({ home_team: "A", away_team: "B", bookmakers: [book("Broken", 1.0, 9.5, 12)] }), null);
}

testMissingScoreNeverGradesAsZeroZero();
testBestH2HSkipsInvalidPrices();
await testResultNormalizerDropsNullScores();
testUnsettledIsNotPersistedAndRealSettlementFollows();
testFormTreatsZeroPointsAsZeroNotNeutral();
console.log("Stage 19 tests OK: missing scores never settle as 0:0, UNSETTLED not persisted, form zero-PPG handled.");
