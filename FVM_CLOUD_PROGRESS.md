# FVM Cloud Progress

## Run 2026-11-30
Baseline: `npm test` green (parity..18) on 478dcfe before changes.

### Fixed (confirmed)
- **Extra-time / penalty-shootout goals leaked into 90-minute data** (`src/providers/footballDataScore.js`, new). football-data v4 `score.fullTime` is the whole-match score (ET goals; for `PENALTY_SHOOTOUT` also shootout goals); the 90' score is `score.regularTime` when `score.duration !== "REGULAR"`. Code read `fullTime` everywhere.
  - Settlement (`providers/results/footballDataResults.js`): a 1-1 (90') won 4-3 on pens was graded result `H`, 9 goals. Before: `{"homeGoals":5,"awayGoals":4,"result":"H"}`; after: `{"homeGoals":1,"awayGoals":1,"result":"D","scoreBasis":"REGULATION"}`. Draw/Under signals were graded LOSS, home/Over WIN.
  - Backtest (`historical/normalize.js`) and live context features (`providers/footballData.js` → production form, challenger league rates/form/Elo, shadow tables) now use the regulation score. Non-regular matches without `regularTime` → unavailable (excluded, counted in `meta.droppedNoRegulationScore`), never guessed.
  - Affects only cup/knockout competitions (CL, EL, CLI). Settlement *rules* unchanged (graders untouched); this is input normalization. Already-stored settlements are NOT rewritten.
  - Test: `tests/stage19.test.js` (in `npm test`).
- Poisson audit (`model/challenger/poisson.js`): 1X2 sums to 1 (err ≤2e-16). Truncation at maxGoals=8 loses up to 0.8% mass at clamp extremes (λH=3.2, λA=2.8), renormalized proportionally → ≤~0.1pp distortion. No fix needed.

### Open (found this run)
- Stored settlements in runtime `data/` for CL/EL/CLI knockout matches decided after 90' may be wrong; needs owner-approved re-audit (cannot see `data/` from cloud; changing historical settlements requires approval).
- `model/probability.js` `recentForm` and `challenger/formAdjustment.js` treat null/missing scores as 0 (`Number(x) || 0`) → would count as 0-0 draw. football-data `status=FINISHED` normally has scores, so low risk; production model math is protected — left as is.
- `npm run doctor` cannot run in cloud: requires `.env` (ALLOWED_CHAT_IDS). Pre-existing.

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

### Next (superseded by run 2026-11-30 list below)
1. (done 2026-11-30: Poisson) Audit `src/model/challenger/*` (Poisson, calibration) with property tests (probabilities sum to 1, monotonicity, truncation at maxGoals=8).
2. Audit risk/quality scores and temporal safety in `historical/featureSnapshot.js`.

### Next (as of 2026-11-30)
1. Audit temporal safety of `historical/featureSnapshot.js` + live context (standings snapshot taken at fetch time vs kickoff for backtests).
2. Audit DQ/Risk/confidence scoring and VALUE/NEAR/WAIT/NO_BET classification (`src/decision/classify.js`, `src/quality`, `src/risk`) for inconsistent inputs.
3. Verify legacy `src/bot.js` is dead code.
