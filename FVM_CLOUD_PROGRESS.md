# FVM Cloud Progress

## Run 2026-12-07
Baseline: PR #1 merged into main; `npm test` green (stages parity..18) before changes. `npm run doctor` cannot run in cloud (no `.env` / ALLOWED_CHAT_IDS) — expected.

### Fixed (confirmed, test `tests/stage19.test.js`)
- **bestH2H accepted invalid prices** (`src/market/oddsMatching.js`). Row 1.0/3.2/99 won the "max odds sum" selection → fake huge away edge/EV. String prices would be concatenated in the sum. Now prices are coerced with `Number` and must be finite and > 1; invalid rows are skipped. Before/after on same input: old picked `Broken {1,3.2,99}`, new picks `Good {2.05,3.25,3.5}`. Edge/EV formulas untouched.
- **Period markets parsed as full-time** (`secondaryOdds.js betKey`, `oddsApiIo.js marketKey`). Substring matching mapped "Goals Over/Under First Half", "Goals Over/Under - Second Half", "Asian Handicap First Half" (API-Football) and any "*handicap*" incl. "European Handicap" (odds-api.io) onto full-time `totals`/`spreads`. Now exact full-time names only. (Totals/spreads not yet used in decisions, but stored in market cache.)
- **Odds band mislabel** (`src/audit/statistics.js`): odds < 1.50 were reported in band "1.50-1.79". Added "<1.50".
- **Telegram channel ROI/CLV bias** (`src/context/telegramPerformance.js`): LOSS without odds counted −1 while WIN without odds was dropped (ROI biased down); `Number(null)` counted missing CLV as 0. Now only priced picks enter ROI and missing CLV is excluded.

### Verified OK (no change)
- Challenger Poisson: matrix renormalised, 1X2 sums to 1 for extreme λ (0.25/0.2, 3.2/0.2). Settlement AH/OU quarter-line grading and half-win/half-loss P/L correct.
- Live context uses only `status=FINISHED` matches (no future results); historical path enforces `assertNoTemporalLeakage`.

### APPROVAL REQUIRED (protected logic — not changed)
1. **CLV sign convention inconsistent** (`src/audit/clv.js`): `oddsClv = closing/issue − 1` (issue 2.00, close 1.90 → −5%, i.e. beating the line shows as *negative*; enforced by stage7 test), while `probabilityClv = closingNoVig − 1/issue` is positive when beating the line. Recommend `oddsClv = issue/closing − 1`. Also `probabilityClv` is always null because `settleOfficialSignal` never passes `allClosingOdds`; MEDIUM/LOW CLV quality is unreachable with the default 30-min window.
2. **Production 1X2 overconfidence early season** (`src/model/probability.js`): 3 games played, PPG 3.0 vs 0.0, GD ±3.3/game → P(home)=0.995, DQ 63 (blocked only because MIN_DATA_QUALITY=65; with 5 games DQ passes). No shrinkage of PPG/GD toward league mean for small samples. Recommend shrinkage (like challenger `shrinkRate`) via shadow test first.
3. `bestH2H` "max odds sum" still prefers outlier books with valid but anomalous prices (e.g. 1.01/30/99). Recommend per-outcome consensus/median or overround sanity band — affects edge inputs.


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
- `src/bot.js` (still open 2026-12-07): confirmed unreferenced by any module/script/start.bat; standalone legacy bot. Contains a legacy duplicate `similarity`/`findOddsEvent`/`bestH2H` (char-overlap > 0.58, no kickoff check). Not the `npm start` entry (`src/app.js`); verify it is dead code, then remove or reuse shared matcher.
- `bestH2H` picks the single bookmaker row with highest odds sum (not best price per outcome); marked TODO in code. Protected logic (edge/EV inputs) — needs owner decision.
- Not yet audited: Poisson/Asian totals/BTTS, DQ/SCI/MAI/FDS, calibration/ROI on history, Telegram market display, Mirassol–Vitória anomaly in stored signals (no runtime `data/` in cloud checkout).

### Next (superseded by run 2026-12-07 — see top)
1. Audit `src/quality/dataQuality.js`, `src/risk/*` (DQ/Risk/Confidence scoring ranges, N/A handling).
2. Audit `aggregateMarket.js` fallback/cache freshness and `marketCache` revision logic.
3. Audit Telegram signal rendering (`src/ui/telegram.js`, `presentation.js`) for market/odds labels.
