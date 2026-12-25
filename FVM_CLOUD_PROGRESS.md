# FVM Cloud Progress

## Run 2026-12-25
Baseline: PR #1 merged into main (478dcfe); `npm test` green before changes.

### Audited (no defect found)
- Challenger Poisson (`src/model/challenger/*`): score matrix renormalised over 0..8, 1X2 sums to 1, lambda clamps, shrinkage, Elo/form use only `context.matches`.
- Temporal safety of the historical context: `createPreMatchContext` keeps only matches strictly before kickoff and asserts it; live context uses `status=FINISHED` only.
- Risk score / decisionConfidenceV2 are diagnostics only: category comes from `classify` + shadow gate, not from Risk.

### Fixed (confirmed)
- **MARKET_DISAGREEMENT Risk flag compared the wrong prices** (`src/risk/riskScore.js`). The old `marketSpread` = max − min over *all* h2h prices of all books, i.e. favourite vs underdog, so the flag ("Bookmaker prices differ materially") fired on almost every fixture with ≥2 books (e.g. 1.90/3.40/4.20 vs 1.92/3.45/4.10 → 2.30 > 1.5 → −6 Risk). Now: per outcome (by name, not position) spread across books; same 1.5 threshold. Same input after fix: 0.10 → no flag. Real disagreement (4.20 vs 6.00 on away) still flags.
- **Malformed decimal odds accepted** (`bestH2H`, market cache). Prices ≤ 1, negative (American), strings or non-finite could become the "best" row and feed edge/EV. Now rows with any invalid price are skipped and invalid quotes are not written to the odds history. Valid numeric odds behave exactly as before.
- Test: `tests/marketOddsValidation.test.js` (in `npm test`). No model math, thresholds or decision logic changed.
- Review fixes (same run, after owner-authorised review): numeric-string odds ("2.10") stay accepted for backward compatibility and are converted to numbers (old code summed them as strings in `bestH2H`); duplicate outcome rows inside one bookmaker no longer count as cross-book disagreement; market-cache round trip and append-only history covered by test; `doctor` OK on quotes written by the new code.
- Overlap: PR #13 (risk spread) and PR #11/#15 (bestH2H price validation) contain equivalent fixes, still unmerged. Open PRs #7–#16 all add `tests/stage19.test.js` and edit `package.json` → merge conflicts; this PR uses a distinct test name. Production device runs `termux-v0.5`, which has a different code layout and is not touched by this PR.

### Open / not yet addressed
- `npm run doctor` cannot run in the cloud checkout (no `.env`, ALLOWED_CHAT_IDS required) — verify locally.
- Challenger `leagueGoalRates`: if the context's league home or away goals total is 0 (tiny samples), attack/defence become 0/0 = NaN and lambdas NaN; clamp does not catch NaN. Shadow gate then reports N/A (fail-safe), but a fallback to default league rates would be cleaner. Touches the shadow model → needs owner OK.
- Still from previous run: legacy `src/bot.js` duplicate matcher; `bestH2H` max-sum row selection (owner decision); calibration/ROI on history and Mirassol–Vitória stored signals (no runtime `data/` in cloud).

### Next
1. Audit `src/quality/dataQuality.js` and the confidence formula inputs for double counting / unreachable values.
2. Audit `src/audit/settlement.js` grading edge cases (postponed/abandoned, AET vs FT) — report only, settlement rules are protected.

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
