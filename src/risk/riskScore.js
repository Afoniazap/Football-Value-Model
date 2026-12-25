import { SourceStatus } from "../providers/providerResult.js";
import { redFlag, Severity } from "./redFlags.js";

function lineupsConfirmed(apiFootballResult) {
  const lineups = apiFootballResult?.data?.lineups || [];
  return Array.isArray(lineups) && lineups.length >= 2;
}

function isValidPrice(price) {
  return typeof price === "number" && Number.isFinite(price) && price > 1;
}

// Cross-bookmaker disagreement: for each outcome (by name) the spread between
// the highest and lowest price quoted by different bookmakers. Prices of
// different outcomes (favourite vs underdog) must never be compared.
export function marketSpread(event) {
  const pricesByOutcome = new Map();
  let books = 0;
  for (const book of event?.bookmakers || []) {
    const market = book.markets?.find(m => m.key === "h2h");
    const outcomes = (market?.outcomes || []).filter(outcome => outcome?.name && isValidPrice(outcome.price));
    if (outcomes.length < 3) continue;
    books += 1;
    for (const outcome of outcomes) {
      if (!pricesByOutcome.has(outcome.name)) pricesByOutcome.set(outcome.name, []);
      pricesByOutcome.get(outcome.name).push(outcome.price);
    }
  }
  if (books < 2) return 0;
  let spread = 0;
  for (const prices of pricesByOutcome.values()) {
    if (prices.length < 2) continue;
    spread = Math.max(spread, Math.max(...prices) - Math.min(...prices));
  }
  return spread;
}

function modelAgreement(model) {
  if (!model?.components) return 100;
  const values = [
    model.components.ppgH,
    model.components.ppgA,
    model.components.gdH,
    model.components.gdA,
    model.components.formH,
    model.components.formA
  ];
  if (values.some(value => !Number.isFinite(value))) return 100;
  const strengthPart = Math.abs((model.components.ppgH - model.components.ppgA) * 0.65 + (model.components.gdH - model.components.gdA) * 0.22);
  const formPart = Math.abs((model.components.formH - model.components.formA) * 0.75);
  const disagreement = Math.min(100, Math.abs(strengthPart - formPart) * 100);
  return Math.max(0, Math.round(100 - disagreement));
}

export function calculateRisk({ item, oddsEvent, apiFootballResult, providerStatuses = [] }) {
  const flags = [];
  let score = 100;

  if (!lineupsConfirmed(apiFootballResult)) {
    flags.push(redFlag(
      "LINEUPS_NOT_CONFIRMED",
      Severity.INFO,
      "Confirmed lineups are not available.",
      "api-football"
    ));
  }

  const injuries = apiFootballResult?.data?.injuries || [];
  if (injuries.length > 0) {
    flags.push(redFlag(
      "INJURIES_REPORTED",
      Severity.INFO,
      `${injuries.length} injuries/absences reported. No automatic key-player penalty without player importance data.`,
      "api-football"
    ));
  }

  const sourceProblems = providerStatuses.filter(result =>
    [SourceStatus.PARTIAL, SourceStatus.QUOTA, SourceStatus.ERROR].includes(result.status)
  );
  for (const source of sourceProblems) {
    flags.push(redFlag(
      "SOURCE_PARTIAL",
      source.status === SourceStatus.ERROR ? Severity.MEDIUM : Severity.LOW,
      `${source.source}: ${source.status}`,
      source.source
    ));
    score -= source.status === SourceStatus.ERROR ? 12 : 6;
  }

  const agreement = modelAgreement(item.model);
  if (agreement < 70) {
    flags.push(redFlag(
      "MODEL_DISAGREEMENT",
      Severity.MEDIUM,
      `Model components agreement is ${agreement}/100.`,
      "model"
    ));
    score -= 12;
  }

  if (marketSpread(oddsEvent) > 1.5) {
    flags.push(redFlag(
      "MARKET_DISAGREEMENT",
      Severity.LOW,
      "Bookmaker prices differ materially.",
      "odds"
    ));
    score -= 6;
  }

  return {
    score: Math.max(0, Math.min(100, score)),
    redFlags: flags,
    modelAgreement: agreement
  };
}

export function calculateDecisionConfidenceV2({ dataQuality, risk, modelAgreement, marketQuality }) {
  return Math.round(
    dataQuality.scoreNormalized * 0.4 +
    risk.score * 0.3 +
    modelAgreement * 0.2 +
    marketQuality * 0.1
  );
}
