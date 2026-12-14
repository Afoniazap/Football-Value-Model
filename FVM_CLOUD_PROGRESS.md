# FVM Cloud Progress

## Run 2026-12-14
Baseline: PR #1 merged; `npm test` green (stages parity..18) after `npm ci`. `npm run doctor` cannot run in cloud (no `.env`, needs ALLOWED_CHAT_IDS).

### Fixed (confirmed, reproduced before fix, test `tests/stage19.test.js`)
- **Fabricated 0:0 settlements from missing scores** (`src/audit/settlement.js`, `src/providers/results/footballDataResults.js`). `Number(null) === 0` passed `Number.isFinite`, so a FINISHED result with null fullTime score normalized to 0:0, and graders settled X / Under / AH+0.5 as WIN (1X2 compared null>null). Now `goalCount()` treats null/""/non-integer/negative as missing -> UNSETTLED; normalizer drops such results. Real 0:0 and numeric-string scores still settle. Settlement rules unchanged.
- **UNSETTLED settlements were persisted permanently** (`src/storage/history.js`). `settleOfficialSignal` returns any existing row, so an UNSETTLED row would block the real settlement forever. UNSETTLED is no longer written.
- **Challenger form treated 0.00 PPG as neutral** (`src/model/challenger/formAdjustment.js`). `pointsPerGame || 1` turned a team that lost all recent games into an average one (all-loss opponent effect 0.070 vs all-draw 0.0625; correct: 0.08 cap). Changed to `??` (no-games case was already neutral). Affects the shadow challenger only (and therefore the main/shadow disagreement gate input); production probabilities, thresholds and gate limits unchanged. Note: CHALLENGER_TEMPERATURE 1.175 was fitted with the bug; refit on next real backtest.
- **bestH2H accepted invalid decimal odds** (`src/market/oddsMatching.js`). Prices <= 1.0 (suspended/placeholder) passed the truthiness check and skewed margin-free probabilities. Bookmaker rows with any price not finite and > 1 are skipped.

### Audited, no defect found
- Challenger Poisson matrix (maxGoals=8, renormalized; lambda clamped <= 3.2 so tail mass negligible), Dixon-Coles-style attack/defense rates and shrinkage directions (home conceded vs league away rate etc.), Elo ordering (chronological, pre-kickoff only), temperature calibration.
- Live context uses `status=FINISHED` matches only; challenger/production features use no target-match data.
- classify(): fair odds = 1/p, EV = p*odds-1, edge vs margin-free (proportional) probability — consistent with shadow comparison.

### Open / not yet addressed
- `src/bot.js` confirmed not imported anywhere (legacy standalone entry with old char-overlap matcher, separate Telegram polling, writes `data/cache.json`). Safe to delete but left in place; recommend owner OK to remove.
- `bestH2H` picks the bookmaker row with highest odds sum, not best price per outcome (protected: edge/EV inputs — owner decision).
- Sanity warnings (EXTREME_FAIR_ODDS, EDGE_OVER_30PP, MODEL_MARKET_DIVERGENCE) are informational only and do not gate VALUE — owner decision whether they should.
- Elo / splitTables / leagueGoalRates also coerce null scores to 0 (`Number(null)`); currently only FINISHED matches are fed, so low risk. Harden with `goalCount` next.
- When current season has no finished matches, footballData uses previous-season matches but current (empty) standings: production `buildModel` then sees playedGames 0 -> possible degenerate PPG. Investigate.
- Not yet audited: DQ/SCI/MAI/FDS/risk scoring, Telegram market display, historical calibration/ROI, Mirassol–Vitória stored signals (no runtime `data/` in cloud).

### Next
1. Harden remaining `Number(null)` score coercions (elo, splitTables, leagueGoalRates, form).
2. Audit `src/quality/dataQuality.js` and `src/risk/*` scoring.
3. Investigate previous-season fallback + empty standings path in production model.

## Run 2026-10-08
Baseline: `npm test` green (stages parity..17) before changes.

### Fixed (confirmed)
- **False-positive odds event matching** (`src/market/oddsMatching.js`). Name similarity used character-set overlap, so unrelated pairs matched and could attach foreign odds to a fixture:
  Real Madrid–Valencia ↔ Real Sociedad–Villarreal (0.84), Inter–Roma ↔ Internacional–Atletico Mineiro (0.71), Mirassol–Vitória ↔ Vitória Guimarães–Mirassol (0.72).
  Now token-based (diacritics stripped, club aliases, fuzzy token ≥0.8 for tokens ≥5 chars), and each side must score ≥0.4. All three cases now give NO_MATCH; diacritic/suffix/alias variants still match.
  Test: `tests/stage18.test.js` (added to `npm test`). No thresholds/model math touched.

- Final audit of the matcher (39 real-world pairs, swap/alias/qualifier/time): fixed false *rejections* (Bayern München↔Munich, Köln↔Cologne, Sporting CP, Vitória BA) via noise tokens + synonyms, and false matches of women's/reserve/youth sides (Chelsea Women, Barcelona B). Kickoff window ±3h verified.
- Residual risk closed: containment now requires generic suffix words (united/city/…) or a confirmed alias; "Santos" vs "Santos Laguna", "Newcastle" vs "Newcastle Jets" etc. are rejected. sport_key/country/league mismatch rejects; odds-api.io matcher now shares the same similarity and rejects league mismatch. Trade-off: unlisted long forms (e.g. "Frankfurt" vs "Eintracht Frankfurt") are rejected until added to CLUB_ALIASES (fail-safe).

### Open / not yet addressed
- `src/bot.js` contains a legacy duplicate `similarity`/`findOddsEvent`/`bestH2H` (char-overlap > 0.58, no kickoff check). Not the `npm start` entry (`src/app.js`); verify it is dead code, then remove or reuse shared matcher.
- `bestH2H` picks the single bookmaker row with highest odds sum (not best price per outcome); marked TODO in code. Protected logic (edge/EV inputs) — needs owner decision.
- Not yet audited: Poisson/Asian totals/BTTS, DQ/SCI/MAI/FDS, calibration/ROI on history, Telegram market display, Mirassol–Vitória anomaly in stored signals (no runtime `data/` in cloud checkout).

### Next
1. Audit `src/model/challenger/*` (Poisson, calibration) with property tests (probabilities sum to 1, monotonicity, truncation at maxGoals=8).
2. Audit risk/quality scores and temporal safety in `historical/featureSnapshot.js`.
