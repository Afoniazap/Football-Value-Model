// One place that decides which provider score is the 90-minute (regulation)
// result. 1X2/OU/AH are regulation-time markets and Form/Team Strength use the
// same goals, so extra-time and shootout goals must never leak in.

// null/undefined/"" mean "no score", not zero (Number(null)===0).
export function goalOrNull(value){
  if(value===null||value===undefined||value==="")return null;
  const number=Number(value);
  return Number.isFinite(number)?number:null;
}

function pair(score){
  const home=goalOrNull(score?.home),away=goalOrNull(score?.away);
  return home===null||away===null?null:{home,away};
}

// API-Football: `goals` excludes shootout goals but INCLUDES extra time, while
// `score.fulltime` is the 90-minute score. Only AET/PEN can differ; without a
// complete `score.fulltime` the previous `goals` behaviour is kept.
export function apiFootballRegulationScore(match){
  const extra=["AET","PEN"].includes(match?.fixture?.status?.short);
  return (extra&&pair(match?.score?.fulltime))||pair(match?.goals);
}

// Football-Data: `fullTime` includes extra time and shootout goals;
// `regularTime` (when complete) is the 90-minute score.
export function footballDataRegulationScore(score){
  return pair(score?.regularTime)||pair(score?.fullTime);
}
