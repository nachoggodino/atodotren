import type { LinePerformance, RankingItem } from "./contracts";

export const LANDING_RANKING_LIMIT = 5;
export const LANDING_RANKING_MIN_SAMPLE = 20;

/** Use exactly the stop-call summary displayed in Directo. */
export function rankLandingLines(lines: readonly LinePerformance[]): readonly RankingItem[] {
  return lines.flatMap((line) => {
    if (line.stats.status !== "available") return [];
    const { observed, punctuality, meanDelaySeconds } = line.stats.value;
    if (observed < LANDING_RANKING_MIN_SAMPLE || punctuality === null) return [];
    return [{ id: line.slug, label: line.code, sample: observed, meanDelaySeconds, punctuality }];
  }).sort((a, b) => a.punctuality - b.punctuality || (b.meanDelaySeconds ?? 0) - (a.meanDelaySeconds ?? 0) || a.id.localeCompare(b.id)).slice(0, LANDING_RANKING_LIMIT);
}
