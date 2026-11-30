import { errorResult, providerResult, SourceStatus } from "./providerResult.js";
import { withRegulationFullTime } from "./footballDataScore.js";

function dateOnly(date) {
  return date.toISOString().slice(0, 10);
}

export async function fetchFixtures({ request, token, horizonHours }) {
  const now = new Date();
  const horizon = new Date(now.getTime() + horizonHours * 3600_000);
  const url = new URL("https://api.football-data.org/v4/matches");
  url.searchParams.set("dateFrom", dateOnly(now));
  url.searchParams.set("dateTo", dateOnly(horizon));

  try {
    const data = await request(url, {
      headers: { "X-Auth-Token": token }
    });

    const fixtures = (data.matches || [])
      .filter(m => ["SCHEDULED", "TIMED"].includes(m.status))
      .filter(m => {
        const kickoff = new Date(m.utcDate);
        return kickoff > now && kickoff <= horizon;
      })
      .map(m => ({
        id: String(m.id),
        competitionCode: m.competition?.code,
        competition: m.competition?.name || "Unknown",
        utcDate: m.utcDate,
        home: m.homeTeam?.name || "Home",
        away: m.awayTeam?.name || "Away",
        homeId: m.homeTeam?.id,
        awayId: m.awayTeam?.id,
        matchday: m.matchday
      }));

    return providerResult({
      status: SourceStatus.OK,
      source: "football-data.fixtures",
      data: fixtures,
      meta: {
        horizonStart: now.toISOString(),
        horizonEnd: horizon.toISOString(),
        horizonHours
      }
    });
  } catch (error) {
    return errorResult("football-data.fixtures", error, {
      horizonStart: now.toISOString(),
      horizonEnd: horizon.toISOString(),
      horizonHours
    });
  }
}

export async function fetchCompetitionContext({ request, token, code }) {
  const source = code ? `football-data.context.${code}` : "football-data.context";

  if (!code) {
    return providerResult({
      status: SourceStatus.NA,
      source,
      data: null,
      meta: { code: null }
    });
  }

  try {
    const [standings, matches] = await Promise.all([
      request(`https://api.football-data.org/v4/competitions/${code}/standings`, {
        headers: { "X-Auth-Token": token }
      }),
      request(`https://api.football-data.org/v4/competitions/${code}/matches?status=FINISHED`, {
        headers: { "X-Auth-Token": token }
      })
    ]);

    let finishedMatches = matches.matches || [];
    let historySeason = null;
    let historyFallbackError = null;
    if (!finishedMatches.length) {
      const currentSeason = Number(String(standings.season?.startDate || "").slice(0, 4));
      if (Number.isInteger(currentSeason)) {
        historySeason = currentSeason - 1;
        try {
          const previousSeason = await request(
            `https://api.football-data.org/v4/competitions/${code}/matches?status=FINISHED&season=${historySeason}`,
            { headers: { "X-Auth-Token": token } }
          );
          finishedMatches = previousSeason.matches || [];
        } catch (error) {
          historyFallbackError = error.message || String(error);
        }
      }
    }

    // Feature inputs must use 90-minute scores; drop matches whose regulation
    // score is unavailable instead of treating them as 0-0 or using ET totals.
    const regulationMatches = finishedMatches.map(withRegulationFullTime).filter(Boolean);
    const droppedNoRegulationScore = finishedMatches.length - regulationMatches.length;

    return providerResult({
      status: SourceStatus.OK,
      source,
      data: {
        standings,
        matches: regulationMatches.slice(-300)
      },
      meta: { code, historySeason, historyFallbackError, droppedNoRegulationScore }
    });
  } catch (error) {
    return errorResult(source, error, { code });
  }
}
