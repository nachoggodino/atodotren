import type { LandingOverviewResponse, MatrixResult, SearchResult, StationAddedDelayMetrics, StationArrivalFilters, StationLiveInsights, StationUpcomingTrain, SummaryStats, TrainDetail } from "@/lib/domain/contracts";
import { EMPTY_STATION_ARRIVAL_FILTERS } from "@/lib/domain/station-arrival-filters";
import { rankLandingLines } from "@/lib/domain/landing-rankings";
import { distributionFromCounts } from "@/lib/domain/delay-policy";
import { MADRID_NETWORK } from "@/lib/domain/network";
import { normalizeSearch, normalizedLineAlias, SEARCH_RESULT_LIMIT } from "@/lib/domain/search";
import type { PublicDataAdapter } from "@/lib/server/data-adapter";
import { fixtureLines, fixtureStationAliases, fixtureStations } from "./catalog";
import { baseStats, c1Patterns, comparison, FIXTURE_NOW, FIXTURE_TODAY, fixtureTrains, historyResponse, isFixtureScenario, linePerformance, lineStats, liveMeta, matrixResponse, type FixtureScenario } from "./builders";

const STATION_ARRIVAL_LIMIT = 10;

function stationArrivalDistance(train: TrainDetail, stationId: string): number | null {
  const pattern = c1Patterns("reverse-branch").find((candidate) => candidate.id === train.patternId);
  if (pattern === undefined) return null;
  const targetIndex = pattern.stops.findIndex((stop) => stop.station.id === stationId);
  if (targetIndex < 0) return null;
  const position = train.position;
  if (position.kind === "unknown") return null;
  if (position.kind === "at_station") {
    const currentIndex = pattern.stops.findIndex((stop) => stop.station.id === position.stationId);
    return currentIndex >= 0 && targetIndex > currentIndex ? targetIndex - currentIndex : null;
  }
  const nextIndex = pattern.stops.findIndex((stop) => stop.station.id === position.toStationId);
  return nextIndex >= 0 && targetIndex >= nextIndex ? targetIndex - nextIndex : null;
}

function fixtureStationTrains(scenario: FixtureScenario, stationId: string, filters: StationArrivalFilters): readonly StationUpcomingTrain[] {
  const now = Date.parse(FIXTURE_NOW);
  return fixtureTrains(scenario)
    .flatMap((train, index) => {
      const distance = stationArrivalDistance(train, stationId);
      if (distance === null) return [];
      const scheduledArrivalAt = new Date(now + (3 + distance * 4 + index) * 60_000).toISOString();
      const probableArrivalAt = train.delaySeconds === null ? null : new Date(Date.parse(scheduledArrivalAt) + train.delaySeconds * 1000).toISOString();
      const lastStoppedStation = train.currentStation ?? (train.observedPastArrivalAt === null ? null : train.previousStation);
      const pattern = c1Patterns("reverse-branch").find((candidate) => candidate.id === train.patternId);
      const targetIndex = pattern?.stops.findIndex((stop) => stop.station.id === stationId) ?? -1;
      const followingStations = pattern?.stops.slice(targetIndex + 1).map((stop) => stop.station) ?? [];
      return [{ ...train, scheduledArrivalAt, probableArrivalAt,
        renfeReportedArrivalAt: null, lastStoppedStation, targetStopSequence: targetIndex + 1,
        arrivalSource: train.delaySeconds === null ? "unavailable" as const : "train-delay" as const,
        platformCode: null, followingStations }];
    })
    .filter((train) => (filters.lineSlugs.length === 0 || filters.lineSlugs.includes(train.line.slug)) && (filters.followingStationId === null || train.followingStations.some((station) => station.id === filters.followingStationId)))
    .sort((left, right) => Date.parse(left.probableArrivalAt ?? left.scheduledArrivalAt ?? FIXTURE_NOW) - Date.parse(right.probableArrivalAt ?? right.scheduledArrivalAt ?? FIXTURE_NOW))
    .slice(0, STATION_ARRIVAL_LIMIT);
}

function fixtureStationStats(scenario: FixtureScenario): SummaryStats {
  const healthy: SummaryStats = {
    ...baseStats,
    scheduled: 310,
    observed: 281,
    punctuality: 219 / 281,
    meanDelaySeconds: 178,
    medianDelaySeconds: 110,
    p90DelaySeconds: 462,
    canceled: 4,
    missing: 25,
    distribution: distributionFromCounts({ early: 22, punctual: 197, "delay-2-5": 31, "delay-5-10": 18, "delay-10-15": 8, "delay-15-plus": 5 }),
  };
  if (scenario === "partial") {
    return {
      ...healthy,
      observed: 168,
      punctuality: 129 / 168,
      meanDelaySeconds: 201,
      medianDelaySeconds: 119,
      p90DelaySeconds: 498,
      missing: 138,
      distribution: distributionFromCounts({ early: 13, punctual: 116, "delay-2-5": 18, "delay-5-10": 11, "delay-10-15": 6, "delay-15-plus": 4 }),
    };
  }
  if (scenario === "outage" || scenario === "zero-observed") {
    return { ...healthy, observed: 0, punctuality: null, meanDelaySeconds: null, medianDelaySeconds: null, p90DelaySeconds: null, canceled: 0, missing: healthy.scheduled, distribution: distributionFromCounts({}) };
  }
  if (scenario === "zero-scheduled") {
    return { ...healthy, scheduled: 0, observed: 0, punctuality: null, meanDelaySeconds: null, medianDelaySeconds: null, p90DelaySeconds: null, canceled: 0, missing: 0, distribution: distributionFromCounts({}) };
  }
  return healthy;
}

function fixtureStationAddedDelay(scenario: FixtureScenario, stationId: string): StationAddedDelayMetrics {
  if (scenario === "outage" || scenario === "zero-observed" || scenario === "zero-scheduled") return { totalAddedDelaySeconds: 0, meanAddedDelaySeconds: null, addedDelaySample: 0 };
  const index = fixtureStations.findIndex((station) => station.id === stationId);
  const meanAddedDelaySeconds = (scenario === "partial" ? -95 : 180) - index * 25;
  const addedDelaySample = scenario === "partial" ? 140 : 250;
  return { meanAddedDelaySeconds, addedDelaySample, totalAddedDelaySeconds: meanAddedDelaySeconds * addedDelaySample };
}

function fixtureStationInsights(scenario: FixtureScenario, stats: SummaryStats, stationId: string): StationLiveInsights {
  const addedDelay = fixtureStationAddedDelay(scenario, stationId);
  if (scenario === "outage") return { delayTrend: [], ...addedDelay };
  const hours = [6, 7, 8, 9, 10, 11, 12];
  const delayTrend = hours.map((hour, index) => ({
    hour,
    sample: 28 + index * 3,
    meanDelaySeconds: stats.meanDelaySeconds === null ? null : Math.max(0, stats.meanDelaySeconds + (index - 3) * 18),
    medianDelaySeconds: stats.medianDelaySeconds === null ? null : Math.max(0, stats.medianDelaySeconds + (index - 3) * 12),
  }));
  return {
    delayTrend,
    ...addedDelay,
  };
}

function failSource(scenario: FixtureScenario): void {
  if (scenario === "source-error") throw new Error("Deterministic fixture data-source failure");
}

function networkStats(scenario: FixtureScenario): SummaryStats {
  if (scenario === "partial") return { ...baseStats, observed: 1390, missing: 1450 };
  if (scenario === "outage") return { ...baseStats, observed: 0, punctuality: null, meanDelaySeconds: null, medianDelaySeconds: null, p90DelaySeconds: null, missing: baseStats.scheduled };
  return baseStats;
}

function fixtureLandingOverview(scenario: FixtureScenario): LandingOverviewResponse {
  const stats = networkStats(scenario);
  const lines = linePerformance(scenario);
  const activeTrains = lines.reduce((sum, line) => sum + line.activeTrains, 0);
  const activeDelaySeconds = scenario === "outage" || scenario === "overnight" || scenario === "stale" ? 0 : activeTrains * 247;
  const completedJourneyContributions = scenario === "outage" ? 0 : 184 * 196;
  const dayDelaySeconds = completedJourneyContributions + activeDelaySeconds;
  const startsAt = Date.parse(`${FIXTURE_TODAY}T03:00:00.000Z`);
  const now = Date.parse(FIXTURE_NOW);
  const lastObservedIndex = Math.max(1, Math.min(42, Math.floor((now - startsAt) / (30 * 60_000))));
  const trend = Array.from({ length: 43 }, (_, index) => {
    const at = startsAt + index * 30 * 60_000;
    return {
      at: new Date(at).toISOString(),
      totalDelaySeconds: at > now ? null : Math.round(dayDelaySeconds * Math.pow(index / lastObservedIndex, 1.18)),
    };
  });
  return { meta: liveMeta(scenario, stats, activeTrains), activeTrains, activeDelaySeconds, dayDelaySeconds, dayPunctuality: stats.punctuality, lineRankings: rankLandingLines(lines), trend };
}

export function createFixtureAdapter(rawScenario: string): PublicDataAdapter {
  const scenario: FixtureScenario = isFixtureScenario(rawScenario) ? rawScenario : "healthy";
  return {
    async lineCatalog() { return fixtureLines; },
    async stationCatalog() { return fixtureStations; },
    async search(query) {
      failSource(scenario);
      if (scenario === "empty-search") return [];
      const needle = normalizedLineAlias(query);
      const normalizedNeedle = normalizeSearch(query);
      const results: SearchResult[] = [];
      for (const line of fixtureLines) {
        const haystack = [line.code, line.slug, line.name.es, line.name.en].map(normalizedLineAlias);
        if (haystack.some((value) => value.includes(needle))) results.push({ kind: "line", id: line.id, slug: { es: line.slug, en: line.slug }, code: line.code, name: line.name });
      }
      for (const station of fixtureStations) {
        const aliases = fixtureStationAliases[station.id] ?? [];
        const haystack = [station.id, station.slug.es, station.slug.en, station.name.es, station.name.en, ...aliases].map(normalizeSearch);
        if (haystack.some((value) => value.includes(normalizedNeedle))) results.push({ kind: "station", id: station.id, slug: station.slug, code: null, name: station.name });
      }
      if (scenario === "ambiguous-search" && normalizedNeedle.includes("aeropuerto")) return results.filter((result) => result.id.startsWith("aeropuerto"));
      return results.slice(0, SEARCH_RESULT_LIMIT);
    },
    async landingStationRankings() {
      failSource(scenario);
      if (scenario === "outage" || scenario === "zero-observed" || scenario === "zero-scheduled") return [];
      return fixtureStations.slice(0, 5).map((station, index) => {
        const metrics = fixtureStationAddedDelay(scenario, station.id);
        return { id: station.id, label: station.name.es, slug: station.slug, sample: metrics.addedDelaySample, meanDelaySeconds: metrics.meanAddedDelaySeconds, punctuality: 0.45 + index * 0.07 };
      });
    },
    async landingOverview() {
      failSource(scenario);
      return fixtureLandingOverview(scenario);
    },
    async liveNetwork() {
      failSource(scenario);
      const stats = networkStats(scenario);
      const lines = linePerformance(scenario);
      const active = lines.reduce((sum, line) => sum + line.activeTrains, 0);
      return { meta: liveMeta(scenario, stats, active), stats, lines };
    },
    async liveLine(slug) {
      failSource(scenario);
      const line = fixtureLines.find((candidate) => normalizedLineAlias(candidate.slug) === normalizedLineAlias(slug));
      if (line === undefined) return null;
      const index = fixtureLines.indexOf(line);
      const trains = line.slug === "c1" ? fixtureTrains(scenario) : [];
      const stats = lineStats(index, scenario);
      return { meta: liveMeta(scenario, stats, trains.length), context: line, stats, comparison: comparison(scenario, index), patterns: line.slug === "c1" ? c1Patterns(scenario) : [], trains };
    },
    async liveStation(slug, _now, filters = EMPTY_STATION_ARRIVAL_FILTERS) {
      failSource(scenario);
      const station = fixtureStations.find((candidate) => candidate.slug.es === slug || candidate.slug.en === slug || candidate.id === slug);
      if (station === undefined) return null;
      const trains = fixtureStationTrains(scenario, station.id, filters);
      const patterns = c1Patterns("reverse-branch");
      const serving = patterns.filter((pattern) => pattern.stops.some((stop) => stop.station.id === station.id));
      const followingStations = [...new Map(serving.flatMap((pattern) => pattern.stops.slice(pattern.stops.findIndex((stop) => stop.station.id === station.id) + 1).map((stop) => [stop.station.id, stop.station] as const))).values()];
      const stats = fixtureStationStats(scenario);
      return { meta: liveMeta(scenario, stats, trains.length), context: station, stats, comparison: comparison(scenario, 2), patterns: [], trains, stationInsights: fixtureStationInsights(scenario, stats, station.id), arrivalFilterOptions: { lines: serving.length === 0 ? [] : [fixtureLines[0]!], followingStations }, arrivalFiltersAvailable: true };
    },
    async journey(serviceDate, journeyId) {
      failSource(scenario);
      return fixtureTrains(scenario).find((item) => item.serviceDate === serviceDate && (item.journeyId === journeyId || item.id === journeyId)) ?? null;
    },
    async historyNetwork(filters) {
      failSource(scenario);
      return historyResponse(filters, "network", MADRID_NETWORK.name.es, MADRID_NETWORK.slug, null, 1, scenario);
    },
    async historyLine(slug, filters) {
      failSource(scenario);
      const line = fixtureLines.find((candidate) => candidate.slug === normalizedLineAlias(slug));
      return line === undefined ? null : historyResponse(filters, "line", line.code, line.id, { es: line.slug, en: line.slug }, fixtureLines.indexOf(line) + 2, scenario);
    },
    async historyStation(slug, filters) {
      failSource(scenario);
      const station = fixtureStations.find((candidate) => candidate.slug.es === slug || candidate.slug.en === slug || candidate.id === slug);
      return station === undefined ? null : historyResponse(filters, "station", station.name.es, station.id, station.slug, fixtureStations.indexOf(station) + 3, scenario);
    },
    async matrix(lineSlug, serviceDate): Promise<MatrixResult> {
      failSource(scenario);
      if (scenario === "matrix-error") throw new Error("Deterministic matrix-only fixture failure");
      if (normalizedLineAlias(lineSlug) !== "c1") return { status: "unavailable", reason: "no-data" };
      if (serviceDate !== FIXTURE_TODAY) return { status: "unavailable", reason: "retention" };
      return { status: "available", matrix: matrixResponse(scenario) };
    },
  };
}
