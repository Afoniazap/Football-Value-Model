// football-data.org v4: score.fullTime is the final score of the whole match.
// For matches that went to extra time it includes extra-time goals, and for
// penalty shootouts it also includes shootout goals. Football betting markets
// (1X2, totals, Asian handicap) and pre-match goal features use the 90-minute
// (regulation) score, which v4 exposes as score.regularTime when
// score.duration !== "REGULAR". If the regulation score cannot be determined
// we return null (unavailable) instead of guessing.

const NON_REGULAR = new Set(["EXTRA_TIME", "PENALTY_SHOOTOUT"]);

function finitePair(score) {
  if (!score) return null;
  const home = score.home;
  const away = score.away;
  if (home === null || home === undefined || away === null || away === undefined) return null;
  const h = Number(home);
  const a = Number(away);
  return Number.isFinite(h) && Number.isFinite(a) ? { home: h, away: a } : null;
}

export function regulationScore(match) {
  const score = match?.score;
  if (!score) return null;
  const duration = score.duration || "REGULAR";
  if (NON_REGULAR.has(duration)) {
    const regular = finitePair(score.regularTime);
    return regular ? { ...regular, duration, source: "regularTime" } : null;
  }
  const full = finitePair(score.fullTime);
  return full ? { ...full, duration, source: "fullTime" } : null;
}

// Returns a copy of the match whose score.fullTime is the regulation score, so
// downstream feature code that reads score.fullTime sees 90-minute goals.
// Returns null only for extra-time/shootout matches whose regulation score is
// unavailable (their fullTime would leak extra-time goals). Regular-duration
// matches are returned unchanged.
export function withRegulationFullTime(match) {
  const duration = match?.score?.duration || "REGULAR";
  if (!NON_REGULAR.has(duration)) return match;
  const regulation = regulationScore(match);
  if (!regulation) return null;
  return {
    ...match,
    score: {
      ...match.score,
      fullTime: { home: regulation.home, away: regulation.away },
      fullTimeIncludingExtra: match.score.fullTime
    }
  };
}
