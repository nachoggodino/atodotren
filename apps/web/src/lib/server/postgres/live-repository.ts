import { stationDisplayName } from "@/lib/domain/station-names";
import type { Capability, Comparison, LinePerformance, LineRef, LiveContextResponse, LiveNetworkResponse, LiveStationResponse, StationArrivalFilters, StationArrivalSource, StationDelayTrendPoint, StationRef, StationUpcomingTrain } from "@/lib/domain/contracts";
import { algorithmProvenance, liveResponseMeta } from "@/lib/domain/data-policy";
import { currentMadridDate, madridHour } from "@/lib/domain/dates";
import { EMPTY_STATION_ARRIVAL_FILTERS, hasStationArrivalFilters } from "@/lib/domain/station-arrival-filters";
import { cacheKey, createCache } from "../cache";
import { LIVE_CACHE_SECONDS, liveCacheWindow, STATION_UPCOMING_TRAIN_LIMIT } from "@/lib/domain/live-policy";
import { fallbackLineColor, MADRID_NETWORK } from "@/lib/domain/network";
import type { CatalogRepository } from "./catalog-repository";
import type { PostgresClient, RawPostgresRow } from "./client";
import { liveTrainFromRow } from "./mappers/train";
import type { MetadataRepository } from "./metadata-repository";
import { parseAggregateRow, parseHealthTimestamp, parseLiveVehicleRow, type AggregateRow } from "./row-parser";
import { emptySummaryStats, summaryFromAggregateRows } from "./stats";
import { currentStopSummaryQuery } from "./stop-summary-query";
import type { StationAddedDelayRepository } from "./station-added-delay-repository";
import type { TopologyRepository } from "./topology-repository";

const COMPARISON_LOOKBACK_DAYS = 56;
const COMPARISON_MIN_SAMPLE = 30;

function strictInteger(value: unknown, field: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw new Error(`Invalid ${field}`);
  return parsed;
}

function strictAggregate(value: unknown, field: string): number {
  const parsed = strictInteger(value, `${field} aggregate`);
  if (parsed < 0) throw new Error(`Invalid ${field} aggregate`);
  return parsed;
}

function strictHour(value: unknown): number {
  const hour = strictAggregate(value, "station hour");
  if (hour > 23) throw new Error("Invalid station hour aggregate");
  return hour;
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== "string" || value === "") throw new Error(`Invalid ${field}`);
  return value;
}

function comparisonFromRow(row: RawPostgresRow | undefined): Capability<Comparison> {
  if (row === undefined || row.valid_delay_observations === null) return { status: "insufficient-sample" };
  const sample = strictAggregate(row.valid_delay_observations, "comparison sample");
  const punctual = strictAggregate(row.punctual_count, "comparison punctual count");
  const signed = strictInteger(row.signed_delay_sum, "comparison delay aggregate");
  if (sample < COMPARISON_MIN_SAMPLE) return { status: "insufficient-sample" };
  return { status: "available", value: { sample, punctuality: punctual / sample, meanDelaySeconds: Math.round(signed / sample) } };
}

function lineAggregateMap(rows: readonly RawPostgresRow[]): ReadonlyMap<string, ReturnType<typeof parseAggregateRow>> {
  const result = new Map<string, ReturnType<typeof parseAggregateRow>>();
  for (const row of rows) {
    if (typeof row.line_slug !== "string" || row.line_slug === "") throw new Error("Invalid line history identity");
    if (result.has(row.line_slug)) throw new Error(`Duplicate current line aggregate for ${row.line_slug}`);
    result.set(row.line_slug, parseAggregateRow(row, "stop-call line summary"));
  }
  return result;
}

function lastStoppedStationFromRow(row: RawPostgresRow): StationRef | null {
  if (row.last_stopped_station_id === null || row.last_stopped_station_id === undefined) return null;
  return {
    id: requiredString(row.last_stopped_station_id, "last stopped station id"),
    slug: {
      es: requiredString(row.last_stopped_station_slug_es, "last stopped station Spanish slug"),
      en: requiredString(row.last_stopped_station_slug_en, "last stopped station English slug"),
    },
    name: {
      es: stationDisplayName(requiredString(row.last_stopped_station_name_es, "last stopped station Spanish name")),
      en: stationDisplayName(requiredString(row.last_stopped_station_name_en, "last stopped station English name")),
    },
  };
}

function parseStationArrivalVehicle(row: RawPostgresRow) {
  // Accept 0038/0039 during the preview rollout. A target-stop delay comes
  // from the same Renfe prediction; timetable-only rows have no live ETA.
  const source = row.arrival_source;
  const arrivalSource = source === "stop-delay" ? "reported" : source === "schedule" ? "unavailable" : source;
  if (arrivalSource !== "reported" && arrivalSource !== "observed" && arrivalSource !== "train-delay" && arrivalSource !== "unavailable") throw new Error("Invalid station arrival source");
  const rawExpected = row.station_expected_arrival_at;
  const expected = arrivalSource === "unavailable" || rawExpected === null ? null : new Date(rawExpected instanceof Date ? rawExpected.getTime() : requiredString(rawExpected, "station expected arrival"));
  if (expected !== null && !Number.isFinite(expected.getTime())) throw new Error("Invalid station expected arrival");
  if (!Array.isArray(row.following_stations)) throw new Error("Invalid following stations");
  const followingStations: StationRef[] = row.following_stations.map((station: unknown) => {
    if (station === null || typeof station !== "object") throw new Error("Invalid following station");
    const s = station as { id?: unknown; slug?: { es?: unknown; en?: unknown }; name?: { es?: unknown; en?: unknown } };
    return {
      id: requiredString(s.id, "following station id"),
      slug: { es: requiredString(s.slug?.es, "following station slug"), en: requiredString(s.slug?.en, "following station slug") },
      name: { es: stationDisplayName(requiredString(s.name?.es, "following station name")), en: stationDisplayName(requiredString(s.name?.en, "following station name")) },
    };
  });
  // Migration 0038 remains usable in previews until 0039 is applied.
  const reportedPlatform = row.reported_platform_code == null ? null : requiredString(row.reported_platform_code, "reported platform code");
  return {
    vehicle: parseLiveVehicleRow({
      ...row,
      scheduled_next_arrival_at: row.station_scheduled_arrival_at,
      reported_next_arrival_at: row.station_reported_arrival_at,
    }),
    lastStoppedStation: lastStoppedStationFromRow(row),
    expectedArrivalAt: expected?.toISOString() ?? null,
    arrivalSource: arrivalSource as StationArrivalSource,
    targetStopSequence: strictAggregate(row.target_stop_sequence, "target stop sequence"),
    platformCode: reportedPlatform,
    followingStations,
  };
}

interface StationAggregateRecord {
  readonly hour: number;
  readonly aggregate: AggregateRow;
}

function stationAggregateRecords(rows: readonly RawPostgresRow[]): readonly StationAggregateRecord[] {
  return rows.map((row) => ({ hour: strictHour(row.scheduled_hour), aggregate: parseAggregateRow(row, "api.history_station_hour") }));
}

function stationDelayTrend(records: readonly StationAggregateRecord[]): readonly StationDelayTrendPoint[] {
  const byHour = new Map<number, AggregateRow[]>();
  for (const record of records) byHour.set(record.hour, [...(byHour.get(record.hour) ?? []), record.aggregate]);
  return [...byHour.entries()].sort(([left], [right]) => left - right).map(([hour, aggregates]) => {
    const stats = summaryFromAggregateRows(aggregates);
    return { hour, sample: stats.observed, meanDelaySeconds: stats.meanDelaySeconds, medianDelaySeconds: stats.medianDelaySeconds };
  });
}

export interface LiveRepository {
  network(now?: Date): Promise<LiveNetworkResponse>;
  line(slug: string, now?: Date): Promise<LiveContextResponse | null>;
  station(slug: string, now?: Date, filters?: StationArrivalFilters): Promise<LiveStationResponse | null>;
}

export function createLiveRepository(client: PostgresClient, catalog: CatalogRepository, metadata: MetadataRepository, topology: TopologyRepository, stationAddedDelay: StationAddedDelayRepository): LiveRepository {
  async function sourceAt(): Promise<string | null> {
    const rows = await client.query("SELECT latest_successful_poll_at FROM api.live_health");
    if (rows.length > 1) throw new Error("api.live_health returned multiple rows");
    return parseHealthTimestamp(rows[0]);
  }

  async function vehicles(lineSlug?: string) {
    const clauses = ["network_slug = $1"];
    const values: unknown[] = [MADRID_NETWORK.slug];
    if (lineSlug !== undefined) {
      values.push(lineSlug);
      clauses.push(`line_slug = $${values.length}`);
    }
    return (await client.query(`SELECT * FROM api.active_live_vehicle WHERE ${clauses.join(" AND ")} ORDER BY captured_at DESC, state_key`, values)).map(parseLiveVehicleRow);
  }

  const stationSummaryCache = createCache();

  async function upcomingStationVehicles(stationId: string, now: Date, filters: StationArrivalFilters) {
    const values = [MADRID_NETWORK.slug, stationId, STATION_UPCOMING_TRAIN_LIMIT, now.toISOString()];
    if (!hasStationArrivalFilters(filters)) {
      const rows = await client.query("SELECT * FROM api.upcoming_station_arrivals($1, $2, $3, $4::timestamptz)", values);
      return { rows: rows.map(parseStationArrivalVehicle), filtersAvailable: true };
    }
    try {
      const rows = await client.query(
        "SELECT * FROM api.upcoming_station_arrivals_filtered($1, $2, $3, $4::timestamptz, $5::text[], $6::text)",
        [...values, filters.lineSlugs, filters.followingStationId],
      );
      return { rows: rows.map(parseStationArrivalVehicle), filtersAvailable: true };
    } catch (error) {
      // Preview may still read migration 0038–0040. Never fake SQL filtering
      // by falling back to the already truncated ten unfiltered trains.
      if (error instanceof Error && "code" in error && error.code === "42883" && error.message.includes("upcoming_station_arrivals_filtered")) {
        return { rows: [], filtersAvailable: false };
      }
      throw error;
    }
  }

  async function comparison(view: "history_line_hour" | "history_station_hour", idColumn: "line_slug" | "station_id", id: string, date: string, hour: number): Promise<Capability<Comparison>> {
    const rows = await client.query(
      `SELECT sum(valid_delay_observations)::bigint AS valid_delay_observations,
        sum(punctual_count)::bigint AS punctual_count,
        sum(signed_delay_sum)::bigint AS signed_delay_sum
       FROM api.${view}
       WHERE network_slug = $1 AND ${idColumn} = $2
         AND service_date < $3::date AND service_date >= $3::date - $4::integer
         AND extract(dow FROM service_date) = extract(dow FROM $3::date)
         AND scheduled_hour = $5`,
      [MADRID_NETWORK.slug, id, date, COMPARISON_LOOKBACK_DAYS, hour],
    );
    return comparisonFromRow(rows[0]);
  }

  return {
    async network(now = new Date()) {
      const date = currentMadridDate(now);
      const query = currentStopSummaryQuery(date);
      const [lines, vehicleRows, health, lineRows, dayMetadata] = await Promise.all([
        catalog.lines(),
        vehicles(),
        sourceAt(),
        client.query(query.sql, query.values),
        metadata.forDates([date], now),
      ]);
      const perLine = lineAggregateMap(lineRows);
      const aggregateRows = [...perLine.values()];
      const stats = summaryFromAggregateRows(aggregateRows);
      const activeByLine = new Map<string, number>();
      for (const vehicle of vehicleRows) activeByLine.set(vehicle.lineSlug, (activeByLine.get(vehicle.lineSlug) ?? 0) + 1);
      const performance: LinePerformance[] = lines.map((line) => {
        const aggregate = perLine.get(line.slug);
        return {
          ...line,
          stats: aggregate === undefined ? { status: "unavailable", reason: "not-provided" } : { status: "available", value: summaryFromAggregateRows([aggregate]) },
          activeTrains: activeByLine.get(line.slug) ?? 0,
        };
      });
      return { meta: liveResponseMeta({ stats, sourceAt: health, activeTrains: vehicleRows.length, serviceDate: date, finalization: dayMetadata.finalization, provenance: algorithmProvenance(aggregateRows.flatMap((row) => row.algorithmVersions)), precision: "mixed", now }), stats, lines: performance };
    },
    async line(slug, now = new Date()) {
      const line = await catalog.line(slug);
      if (line === null) return null;
      const date = currentMadridDate(now);
      const query = currentStopSummaryQuery(date, slug);
      const [vehicleRows, health, summaryRows, patterns, dayMetadata, usual] = await Promise.all([
        vehicles(slug),
        sourceAt(),
        client.query(query.sql, query.values),
        topology.patterns(slug),
        metadata.forDates([date], now),
        comparison("history_line_hour", "line_slug", slug, date, madridHour(now)),
      ]);
      if (summaryRows.length > 1) throw new Error(`Duplicate current line aggregate for ${slug}`);
      const aggregates = summaryRows.map((row) => parseAggregateRow(row, "stop-call line summary"));
      const stats = aggregates.length === 0 ? emptySummaryStats() : summaryFromAggregateRows(aggregates);
      const trains = vehicleRows.map((row) => liveTrainFromRow(row, line));
      return { meta: liveResponseMeta({ stats, sourceAt: health, activeTrains: trains.length, serviceDate: date, finalization: dayMetadata.finalization, provenance: algorithmProvenance(aggregates.flatMap((row) => row.algorithmVersions)), precision: "mixed", now }), context: line, stats, comparison: usual, patterns, trains };
    },
    async station(slug, now = new Date(), filters = EMPTY_STATION_ARRIVAL_FILTERS) {
      const station = await catalog.station(slug);
      if (station === null) return null;
      const date = currentMadridDate(now);
      // Filter combinations share station-wide metrics within the same refresh
      // window; selecting another line must not repeat all summary queries.
      const [summary, board, lines, options] = await Promise.all([
        stationSummaryCache(cacheKey([station.id, date, liveCacheWindow(now)]), LIVE_CACHE_SECONDS, async () => {
          const [rows, health, dayMetadata, usual, addedDelay] = await Promise.all([
            client.query("SELECT * FROM api.history_station_hour WHERE network_slug = $1 AND station_id = $2 AND service_date = $3::date", [MADRID_NETWORK.slug, station.id, date]),
            sourceAt(),
            metadata.forDates([date], now),
            comparison("history_station_hour", "station_id", station.id, date, madridHour(now)),
            stationAddedDelay.station(station.id, date, now),
          ]);
          const records = stationAggregateRecords(rows);
          const aggregates = records.map((record) => record.aggregate);
          const stats = aggregates.length === 0 ? emptySummaryStats() : summaryFromAggregateRows(aggregates);
          return { health, dayMetadata, usual, stats, aggregates, stationInsights: { delayTrend: stationDelayTrend(records), ...addedDelay } };
        }),
        upcomingStationVehicles(station.id, now, filters),
        catalog.lines(),
        topology.stationFilterOptions(station.id),
      ]);
      const { health, dayMetadata, usual, stats, aggregates, stationInsights } = summary;
      const vehicleRows = board.rows;
      const lineMap = new Map(lines.map((line) => [line.slug, line]));
      const trains: StationUpcomingTrain[] = vehicleRows.map(({ vehicle, lastStoppedStation, expectedArrivalAt, arrivalSource, targetStopSequence, platformCode, followingStations }) => {
        const train = liveTrainFromRow(vehicle, lineMap.get(vehicle.lineSlug) ?? ({ id: `line-${vehicle.lineSlug}`, slug: vehicle.lineSlug, code: vehicle.publicCode, name: { es: vehicle.lineNameEs, en: vehicle.lineNameEn }, color: fallbackLineColor(vehicle.lineSlug) } satisfies LineRef));
        return {
          ...train,
          probableArrivalAt: expectedArrivalAt,
          information: {
            ...train.information,
            probableArrival: arrivalSource === "reported" ? { origin: "reported", confidence: "high" }
              : arrivalSource === "unavailable" ? { origin: "unavailable", confidence: "unavailable" }
              : { origin: "inferred", confidence: arrivalSource === "train-delay" ? "low" : "medium" },
          },
          lastStoppedStation, arrivalSource, targetStopSequence, platformCode, followingStations,
        };
      });
      return { meta: liveResponseMeta({ stats, sourceAt: health, activeTrains: trains.length, serviceDate: date, finalization: dayMetadata.finalization, provenance: algorithmProvenance(aggregates.flatMap((row) => row.algorithmVersions)), precision: "mixed", now }), context: station, stats, comparison: usual, patterns: [], trains, stationInsights, arrivalFilterOptions: { lines: lines.filter((line) => options.lineSlugs.includes(line.slug)), followingStations: options.followingStations }, arrivalFiltersAvailable: board.filtersAvailable };
    },
  };
}
