import "server-only";

import type { HistoryFilters, HistoryResponse, LandingOverviewResponse, LandingRankings, MatrixResult, StationArrivalFilters } from "@/lib/domain/contracts";
import { madridDateOffset } from "@/lib/domain/dates";
import { MADRID_NETWORK } from "@/lib/domain/network";
import { completeHistoryTrend } from "@/lib/domain/history-analysis";
import { boundedDateRange } from "@/lib/domain/filters";
import type { HistoryAnalysisContext, HistoryHeatmapRequest, HistoryHeatmapResponse, HistoryTrendPoint } from "@/lib/domain/history-analysis";
import { EMPTY_STATION_ARRIVAL_FILTERS } from "@/lib/domain/station-arrival-filters";
import { LIVE_CACHE_SECONDS, liveCacheWindow } from "@/lib/domain/live-policy";
import { fixtureHistoryHeatmap, fixtureHistoryTrend, fixtureLineDirections } from "@/lib/fixtures/history-analysis";
import { effectiveFixtureScenario, getDataAdapter } from "./adapter";
import { cacheKey, getCached } from "./cache";
import { cacheSecondsForDate, cacheSecondsForHistory } from "./history-request";

export { LIVE_CACHE_SECONDS } from "@/lib/domain/live-policy";
export const CATALOG_CACHE_SECONDS = 86_400;

function scenarioKey(scenario: string | undefined): string {
  return effectiveFixtureScenario(scenario) ?? "production";
}

export async function getLineCatalog(scenario?: string) {
  return (await getDataAdapter(scenario)).lineCatalog();
}

export async function getStationCatalog() {
  return getCached(cacheKey(["stations", scenarioKey(undefined)]), CATALOG_CACHE_SECONDS, async () =>
    (await getDataAdapter()).stationCatalog(),
  );
}

export async function searchCatalog(query: string, scenario?: string) {
  const normalized = query.trim().slice(0, 100);
  if (normalized === "") return [];
  const adapter = await getDataAdapter(scenario);
  return getCached(cacheKey(["search", scenarioKey(scenario), normalized.toLowerCase()]), CATALOG_CACHE_SECONDS, () => adapter.search(normalized));
}

export async function getLandingOverview(scenario?: string) {
  const adapter = await getDataAdapter(scenario);
  return getCached(cacheKey(["landing", "overview", scenarioKey(scenario)]), LIVE_CACHE_SECONDS, () => adapter.landingOverview());
}

export async function getLandingRankings(overview: Promise<LandingOverviewResponse>, scenario?: string): Promise<LandingRankings> {
  const now = new Date();
  const today = madridDateOffset(0, now);
  const adapter = await getDataAdapter(scenario);
  // The station repository shares a live snapshot with Directo.
  const [stations, data] = await Promise.all([
    adapter.landingStationRankings?.(today, now) ?? Promise.resolve([]),
    overview,
  ]);
  return { stations, lines: data.lineRankings };
}

export async function getLandingHistoryTrend(scenario?: string): Promise<readonly HistoryTrendPoint[]> {
  const now = new Date();
  const from = madridDateOffset(-29, now);
  const yesterday = madridDateOffset(-1, now);
  const today = madridDateOffset(0, now);
  const context = { kind: "network", key: MADRID_NETWORK.slug } as const;
  const filters = { weekdays: [], hour: null, direction: null } as const;
  // Closed dates and the current date keep their existing independent cache lifetimes.
  const [past, current] = await Promise.all([
    getHistoryTrend(context, { ...filters, from, to: yesterday }, scenario),
    getHistoryTrend(context, { ...filters, from: today, to: today }, scenario),
  ]);
  return completeHistoryTrend([...past, ...current], from, today);
}

export async function getLiveNetwork(scenario?: string) {
  const adapter = await getDataAdapter(scenario);
  return getCached(cacheKey(["live", "network", scenarioKey(scenario)]), LIVE_CACHE_SECONDS, () => adapter.liveNetwork());
}

export async function getLiveLine(slug: string, scenario?: string) {
  const adapter = await getDataAdapter(scenario);
  return getCached(cacheKey(["live", "line", slug, scenarioKey(scenario)]), LIVE_CACHE_SECONDS, () => adapter.liveLine(slug));
}

export async function getLiveStation(slug: string, scenario?: string, filters: StationArrivalFilters = EMPTY_STATION_ARRIVAL_FILTERS) {
  const adapter = await getDataAdapter(scenario);
  const now = new Date();
  return getCached(cacheKey(["live", "station", slug, scenarioKey(scenario), madridDateOffset(0, now), liveCacheWindow(now), filters]), LIVE_CACHE_SECONDS, () => adapter.liveStation(slug, now, filters));
}

export async function getJourney(serviceDate: string, journeyId: string, scenario?: string) {
  const adapter = await getDataAdapter(scenario);
  return getCached(cacheKey(["journey", serviceDate, journeyId, scenarioKey(scenario)]), LIVE_CACHE_SECONDS, () => adapter.journey(serviceDate, journeyId));
}

export async function getHistoryNetwork(filters: HistoryFilters, scenario?: string): Promise<HistoryResponse> {
  const safe = boundedDateRange(filters);
  const adapter = await getDataAdapter(scenario);
  return getCached(cacheKey(["history", "network", scenarioKey(scenario), safe]), cacheSecondsForHistory(safe), () => adapter.historyNetwork(safe));
}

export async function getHistoryLine(slug: string, filters: HistoryFilters, scenario?: string): Promise<HistoryResponse | null> {
  const safe = boundedDateRange(filters);
  const adapter = await getDataAdapter(scenario);
  return getCached(cacheKey(["history", "line", slug, scenarioKey(scenario), safe]), cacheSecondsForHistory(safe), () => adapter.historyLine(slug, safe));
}

export async function getHistoryStation(slug: string, filters: HistoryFilters, scenario?: string): Promise<HistoryResponse | null> {
  const safe = boundedDateRange(filters);
  const adapter = await getDataAdapter(scenario);
  return getCached(cacheKey(["history", "station", slug, scenarioKey(scenario), safe]), cacheSecondsForHistory(safe), () => adapter.historyStation(slug, safe));
}

export async function getHistoryTrend(context: HistoryAnalysisContext, filters: HistoryFilters, scenario?: string): Promise<readonly HistoryTrendPoint[]> {
  const safe = boundedDateRange(filters);
  const adapter = await getDataAdapter(scenario);
  return getCached(cacheKey(["history-analysis", "trend", context, scenarioKey(scenario), safe]), cacheSecondsForHistory(safe), () =>
    adapter.historyTrend === undefined ? Promise.resolve(fixtureHistoryTrend(context, safe)) : adapter.historyTrend(context, safe));
}

export async function getHistoryHeatmap(request: HistoryHeatmapRequest, scenario?: string): Promise<HistoryHeatmapResponse> {
  const safeFilters = boundedDateRange(request.filters);
  const safeRequest: HistoryHeatmapRequest = { ...request, filters: safeFilters };
  const adapter = await getDataAdapter(scenario);
  const { historyHeatmap } = adapter;
  const data = await getCached(cacheKey(["history-analysis", "heatmap", scenarioKey(scenario), safeRequest]), cacheSecondsForHistory(safeFilters), () =>
    historyHeatmap === undefined ? Promise.resolve(fixtureHistoryHeatmap(safeRequest)) : historyHeatmap.call(adapter, safeRequest));
  // Classify the adapter separately from the cached payload so older cache entries still have accurate attribution.
  return { ...data, source: historyHeatmap === undefined ? "fixture" : "renfe" };
}

export async function getLineDirections(slug: string, scenario?: string) {
  const normalized = slug.trim().toLowerCase();
  const adapter = await getDataAdapter(scenario);
  return adapter.lineDirections === undefined ? fixtureLineDirections(normalized) : adapter.lineDirections(normalized);
}

export async function getMatrix(lineSlug: string, serviceDate: string, scenario?: string): Promise<MatrixResult> {
  try {
    const adapter = await getDataAdapter(scenario);
    return await getCached(cacheKey(["matrix", lineSlug, serviceDate, scenarioKey(scenario)]), cacheSecondsForDate(serviceDate), () => adapter.matrix(lineSlug, serviceDate));
  } catch {
    return { status: "failed", reason: "temporarily-unavailable" };
  }
}
