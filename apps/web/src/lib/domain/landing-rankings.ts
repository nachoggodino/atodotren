import type { LandingOverviewResponse, LandingRankingCandidates, RankingItem } from "./contracts";

export const LANDING_RANKING_LIMIT = 5;

/** Use live journey punctuality and keep the independently aggregated stop delay. */
export function rankLandingLines(candidates: LandingRankingCandidates["lines"], live: LandingOverviewResponse["linePunctuality"]): readonly RankingItem[] {
  const punctualityById = new Map(live.map((line) => [line.id, line.punctuality]));
  return candidates.flatMap((line) => {
    const punctuality = punctualityById.get(line.id);
    return punctuality === undefined || punctuality === null ? [] : [{ ...line, punctuality }];
  }).sort((a, b) => a.punctuality - b.punctuality || (b.meanDelaySeconds ?? 0) - (a.meanDelaySeconds ?? 0) || a.id.localeCompare(b.id)).slice(0, LANDING_RANKING_LIMIT);
}
