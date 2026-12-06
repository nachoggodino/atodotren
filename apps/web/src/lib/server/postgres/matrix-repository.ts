import type { DelayBucketId, DirectionId, MatrixCell, MatrixDirection, MatrixJourney, MatrixResponse, MatrixResult, StationRef, SummaryStats } from "@/lib/domain/contracts";
import { historicalResponseMeta } from "@/lib/domain/data-policy";
import { currentMadridDate, isCalendarDate, offsetCalendarDate } from "@/lib/domain/dates";
import { delayBucketForSeconds, distributionFromCounts, PUNCTUALITY_THRESHOLD_SECONDS } from "@/lib/domain/delay-policy";
import { ValidationError } from "@/lib/domain/errors";
import { isOrderedSubsequence, mergeStationSequences, orderedStops } from "@/lib/domain/station-order";
import type { CatalogRepository } from "./catalog-repository";
import type { PostgresClient } from "./client";
import { stationFromCatalogRow } from "./mappers/catalog";
import type { MetadataRepository } from "./metadata-repository";
import { parseMatrixRow, type MatrixRow } from "./row-parser";
import type { TopologyRepository } from "./topology-repository";

export const MATRIX_RETENTION_DAYS = 30;
const MATRIX_DATABASE_MAX_ROWS = 6000;

function matrixSummary(cells: readonly MatrixCell[]): SummaryStats {
  const delays = cells.flatMap((cell) => cell.delaySeconds === null ? [] : [cell.delaySeconds]);
  const counts: Partial<Record<DelayBucketId, number>> = {};
  for (const delay of delays) { const bucket = delayBucketForSeconds(delay); counts[bucket] = (counts[bucket] ?? 0) + 1; }
  const sorted = [...delays].sort((left, right) => left - right);
  return {
    scheduled: cells.length,
    observed: delays.length,
    punctuality: delays.length === 0 ? null : delays.filter((delay) => delay <= PUNCTUALITY_THRESHOLD_SECONDS).length / delays.length,
    meanDelaySeconds: delays.length === 0 ? null : Math.round(delays.reduce((sum, delay) => sum + delay, 0) / delays.length),
    medianDelaySeconds: sorted.length === 0 ? null : sorted[Math.floor((sorted.length - 1) / 2)] ?? null,
    p90DelaySeconds: sorted.length === 0 ? null : sorted[Math.max(0, Math.ceil(sorted.length * 0.9) - 1)] ?? null,
    canceled: cells.filter((cell) => cell.state === "canceled").length,
    missing: cells.filter((cell) => cell.state === "missing_evidence").length,
    distribution: distributionFromCounts(counts),
  };
}

export interface MatrixRepository { get(lineSlug: string, serviceDate: string, now?: Date): Promise<MatrixResult> }

function inferDirection(rows: readonly MatrixRow[], candidates: readonly { id: string; direction: DirectionId; ids: readonly string[] }[]): DirectionId | null {
  const provided = new Set(rows.flatMap((row) => row.direction === null ? [] : [row.direction]));
  if (provided.size > 0) return provided.size === 1 ? [...provided][0]! : null;
  const patternIds = new Set(rows.flatMap((row) => row.patternId === null ? [] : [row.patternId]));
  if (patternIds.size > 0) {
    if (patternIds.size !== 1) return null;
    return candidates.find((candidate) => patternIds.has(candidate.id))?.direction ?? null;
  }
  const ids = rows.map((row) => row.station.id);
  if (ids.length < 2) return null;
  const matches = new Set(candidates.filter((candidate) => isOrderedSubsequence(ids, candidate.ids)).map((candidate) => candidate.direction));
  return matches.size === 1 ? [...matches][0]! : null;
}

export function createMatrixRepository(client: PostgresClient, catalog: CatalogRepository, metadata: MetadataRepository, topology: TopologyRepository): MatrixRepository {
  return {
    async get(lineSlug, serviceDate, now = new Date()) {
      if (!isCalendarDate(serviceDate)) throw new ValidationError("Invalid matrix service date", "invalid-service-date");
      const line = await catalog.line(lineSlug);
      if (line === null) return { status: "unavailable", reason: "no-data" };
      const today = currentMadridDate(now);
      if (serviceDate > today) return { status: "unavailable", reason: "no-data" };
      if (serviceDate < offsetCalendarDate(today, -MATRIX_RETENTION_DAYS)) return { status: "unavailable", reason: "retention" };

      const rawRows = await client.query("SELECT * FROM api.recent_line_matrix_v2($1, $2::date, $3::integer)", [lineSlug, serviceDate, MATRIX_DATABASE_MAX_ROWS]);
      if (rawRows.length >= MATRIX_DATABASE_MAX_ROWS) return { status: "failed", reason: "result-too-large" };
      if (rawRows.length === 0) return { status: "unavailable", reason: "no-data" };
      const rows = rawRows.map(parseMatrixRow);
      const versions = [...new Set(rows.flatMap((row) => row.feedVersionId === null ? [] : [row.feedVersionId]))];
      const historicalPatternIds = new Set(rows.flatMap((row) => row.patternId === null ? [] : [row.patternId]));
      const topologyPatterns = serviceDate === today
        ? await topology.patterns(lineSlug)
        : versions.length > 0 ? (await topology.patterns(lineSlug, versions)).filter((pattern) => historicalPatternIds.has(pattern.id)) : [];
      const patterns = topologyPatterns.map((pattern) => ({
        direction: pattern.direction.id,
        stations: orderedStops(pattern).map((stop) => stop.station),
        id: pattern.id,
      })).sort((left, right) => right.stations.length - left.stations.length || left.id.localeCompare(right.id));
      const candidates = patterns.map(({ direction, stations, id }) => ({ id, direction, ids: stations.map((station) => station.id) }));
      const rowsByJourney = new Map<string, MatrixRow[]>();
      for (const row of rows) {
        const group = rowsByJourney.get(row.journeyId);
        if (group === undefined) rowsByJourney.set(row.journeyId, [row]);
        else group.push(row);
      }
      const sequences = new Map<MatrixDirection, (readonly StationRef[])[]>();
      for (const { direction, stations } of patterns) {
        const group = sequences.get(direction);
        if (group === undefined) sequences.set(direction, [stations]);
        else group.push(stations);
      }
      const journeys: MatrixJourney[] = [];
      const cells: MatrixCell[] = [];
      for (const [journeyId, journeyRows] of rowsByJourney) {
        journeyRows.sort((left, right) => left.stopSequence - right.stopSequence);
        const direction = inferDirection(journeyRows, candidates);
        const stations = journeyRows.map((row) => stationFromCatalogRow(row.station));
        // Prefer the canonical pattern's endpoints; a partial sequence alone is not proof of the destination.
        const exact = patterns.find((pattern) => pattern.direction === direction && journeyRows.every((row) => row.patternId === pattern.id));
        const completePattern = exact ?? patterns.find((pattern) => pattern.direction === direction
          && pattern.stations.length === stations.length && pattern.stations.every((station, index) => station.id === stations[index]?.id));
        journeys.push({ id: journeyId, label: journeyRows[0]!.sourceTripId, direction: direction === null ? null : {
          id: direction, headsign: null, from: completePattern?.stations[0] ?? null, to: completePattern?.stations.at(-1) ?? null,
        } });
        const key = direction ?? "unknown";
        const group = sequences.get(key);
        if (group === undefined) sequences.set(key, [stations]);
        else group.push(stations);
        for (const row of journeyRows) cells.push({ journeyId, stationId: row.station.id, scheduledAt: row.scheduledArrivalAt, reportedAt: row.reportedAt, delaySeconds: row.selectedDelaySeconds, state: row.evidenceState });
      }
      const stationsByDirection = Object.fromEntries([...sequences].map(([direction, group]) => [direction, mergeStationSequences(group)]));
      const allStations = [...new Map(Object.values(stationsByDirection).flat().map((station) => [station.id, station])).values()];
      const stats = matrixSummary(cells);
      const dayMetadata = await metadata.forDates([serviceDate], now);
      const matrix: MatrixResponse = {
        meta: historicalResponseMeta({ stats, serviceDate, finalization: dayMetadata.finalization, provenance: { kind: "none" }, precision: "reported", now }),
        line,
        date: serviceDate,
        stations: allStations,
        stationsByDirection,
        journeys,
        cells,
      };
      return { status: "available", matrix };
    },
  };
}
