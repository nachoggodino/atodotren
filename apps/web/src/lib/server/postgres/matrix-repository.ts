import type { DelayBucketId, DirectionId, MatrixCell, MatrixJourney, MatrixResponse, MatrixResult, SchematicPattern, StationRef, SummaryStats } from "@/lib/domain/contracts";
import { historicalResponseMeta } from "@/lib/domain/data-policy";
import { currentMadridDate, isCalendarDate, offsetCalendarDate } from "@/lib/domain/dates";
import { delayBucketForSeconds, distributionFromCounts, PUNCTUALITY_THRESHOLD_SECONDS } from "@/lib/domain/delay-policy";
import { ValidationError } from "@/lib/domain/errors";
import { canonicalStopsByDirection } from "@/lib/domain/schematic";
import type { CatalogRepository } from "./catalog-repository";
import type { PostgresClient } from "./client";
import { stationFromCatalogRow } from "./mappers/catalog";
import type { MetadataRepository } from "./metadata-repository";
import { parseMatrixRow } from "./row-parser";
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

function inferDirection(rows: readonly ReturnType<typeof parseMatrixRow>[], patterns: readonly SchematicPattern[]): DirectionId | null {
  const provided = rows.find((row) => row.direction !== null)?.direction ?? null;
  if (provided !== null && rows.every((row) => row.direction === provided || row.direction === null)) return provided;
  const stationIds = [...rows].sort((left, right) => left.stopSequence - right.stopSequence).map((row) => row.station.id);
  const match = patterns.find((pattern) => {
    const patternIds = [...pattern.stops].sort((left, right) => left.order - right.order).map((stop) => stop.station.id);
    return stationIds.length > 0 && stationIds.every((stationId, index) => patternIds[index] === stationId);
  });
  return match?.direction.id ?? null;
}

function mergeStationsByDirection(rows: readonly ReturnType<typeof parseMatrixRow>[], patterns: readonly SchematicPattern[], directionByJourney: ReadonlyMap<string, DirectionId | null>): NonNullable<MatrixResponse["stationsByDirection"]> {
  const stationsByDirection = new Map<DirectionId, StationRef[]>();
  for (const [direction, stops] of canonicalStopsByDirection(patterns)) stationsByDirection.set(direction, stops.map((stop) => stop.station));
  for (const row of rows) {
    const direction = directionByJourney.get(row.journeyId);
    if (direction === null || direction === undefined) continue;
    const stations = stationsByDirection.get(direction) ?? [];
    if (!stations.some((station) => station.id === row.station.id)) stations.push(stationFromCatalogRow(row.station));
  }
  return Object.fromEntries([...stationsByDirection.entries()].map(([direction, stations]) => [String(direction), stations]));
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

      const rawRows = await client.query("SELECT * FROM api.recent_line_matrix($1, $2::date, $3::integer)", [lineSlug, serviceDate, MATRIX_DATABASE_MAX_ROWS]);
      if (rawRows.length >= MATRIX_DATABASE_MAX_ROWS) return { status: "failed", reason: "result-too-large" };
      if (rawRows.length === 0) return { status: "unavailable", reason: "no-data" };
      const rows = rawRows.map(parseMatrixRow);
      const patterns = await topology.patterns(lineSlug);
      const rowsByJourney = new Map<string, typeof rows>();
      for (const row of rows) rowsByJourney.set(row.journeyId, [...(rowsByJourney.get(row.journeyId) ?? []), row]);
      const directionByJourney = new Map<string, DirectionId | null>();
      for (const [journeyId, journeyRows] of rowsByJourney) directionByJourney.set(journeyId, inferDirection(journeyRows, patterns));
      const journeys = new Map<string, MatrixJourney>();
      const cells: MatrixCell[] = [];
      for (const row of rows) {
        const station = stationFromCatalogRow(row.station);
        if (!journeys.has(row.journeyId)) {
          const direction = directionByJourney.get(row.journeyId) ?? null;
          journeys.set(row.journeyId, { id: row.journeyId, label: row.sourceTripId, direction: direction === null ? null : { id: direction, headsign: null, from: null, to: null } });
        }
        cells.push({ journeyId: row.journeyId, stationId: station.id, scheduledAt: row.scheduledArrivalAt, reportedAt: row.reportedAt, delaySeconds: row.selectedDelaySeconds, state: row.evidenceState });
      }
      const stationsByDirection = mergeStationsByDirection(rows, patterns, directionByJourney);
      const allStations = [...new Map([
        ...Object.values(stationsByDirection ?? {}).flat(),
        ...rows.map((row) => stationFromCatalogRow(row.station)),
      ].map((station) => [station.id, station])).values()];
      const stats = matrixSummary(cells);
      const dayMetadata = await metadata.forDates([serviceDate], now);
      const matrix: MatrixResponse = {
        meta: historicalResponseMeta({ stats, serviceDate, finalization: dayMetadata.finalization, provenance: { kind: "none" }, precision: "reported", now }),
        line,
        date: serviceDate,
        stations: allStations,
        stationsByDirection,
        journeys: [...journeys.values()],
        cells,
      };
      return { status: "available", matrix };
    },
  };
}
