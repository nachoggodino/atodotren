import { describe, expect, it } from "vitest";
import type { PublicDataAdapter } from "@/lib/server/data-adapter";
import { createFixtureAdapter } from "@/lib/fixtures/scenarios";
import { currentMadridDate } from "@/lib/domain/dates";
import type { HistoryFilters } from "@/lib/domain/contracts";
import type { WebServerConfig } from "@/lib/server/config";
import { createPostgresAdapter } from "@/lib/server/postgres-adapter";
import type { PostgresClient, RawPostgresRow } from "@/lib/server/postgres/client";

const EXPECTED_BUCKETS = ["early", "punctual", "delay-2-5", "delay-5-10", "delay-10-15", "delay-15-plus"] as const;
type ContractScenario = "healthy" | "stale" | "outage" | "mixed";

interface AdapterHarness {
  readonly date: string;
  create(scenario: ContractScenario): PublicDataAdapter;
}

function contractFilters(date: string): HistoryFilters {
  return { from: date, to: date, weekdays: [], hour: 8, direction: 1 };
}

function expectNormalizedDistribution(values: readonly { readonly id: string; readonly count: number }[]) {
  expect(values.map((item) => item.id)).toEqual(EXPECTED_BUCKETS);
  expect(values.every((item) => Number.isInteger(item.count) && item.count >= 0)).toBe(true);
}

function publicDataAdapterContract(name: string, harness: AdapterHarness) {
  describe(`${name} PublicDataAdapter contract`, () => {
    it("searches canonical entities without leaking provider shapes", async () => {
      const results = await harness.create("healthy").search("Atocha");
      const station = results.find((result) => result.kind === "station");
      expect(station).toBeDefined();
      expect(station?.slug.es).toBeTruthy();
      expect(station?.slug.en).toBeTruthy();
      expect(station).not.toHaveProperty("station_slug_es");
    });

    it("exposes live line statistics as data or an explicit capability", async () => {
      const data = await harness.create("healthy").liveNetwork();
      expect(data.lines.length).toBeGreaterThan(0);
      expectNormalizedDistribution(data.stats.distribution);
      for (const line of data.lines) {
        expect(["available", "insufficient-sample", "unavailable"]).toContain(line.stats.status);
        if (line.stats.status === "available") expectNormalizedDistribution(line.stats.value.distribution);
      }
    });

    it("keeps comparisons, topology, directions and position evidence semantic", async () => {
      const adapter = harness.create("healthy");
      const line = await adapter.liveLine("c1");
      const station = await adapter.liveStation("atocha");
      expect(line).not.toBeNull();
      expect(station).not.toBeNull();
      expect(["available", "insufficient-sample", "unavailable"]).toContain(line?.comparison.status);
      expect(["available", "insufficient-sample", "unavailable"]).toContain(station?.comparison.status);
      expect(new Set(line?.patterns.map((pattern) => pattern.direction.id))).toEqual(new Set([0, 1]));
      expect(line?.trains.some((train) => train.position.kind === "unknown")).toBe(true);
      expect(line?.trains.every((train) => ["reported_only", "observed_presence", "skipped", "canceled", "missing_evidence", "pending"].includes(train.state))).toBe(true);
      expect(line?.trains.every((train) => train.position.basis !== "unavailable" || train.position.kind === "unknown")).toBe(true);
      expect(station?.trains.length).toBeGreaterThan(0);
      expect(station?.trains.length).toBeLessThanOrEqual(10);
      expect(station?.trains.every((train) => train.scheduledArrivalAt !== null)).toBe(true);
      expect(station?.trains.some((train) => train.lastStoppedStation !== null)).toBe(true);
      expect(station?.trains.every((train) => train.arrivalSource !== "unavailable" && train.probableArrivalAt !== null)).toBe(true);
      expect(station?.trains.every((train) => train.followingStations.every((stop) => stop.id !== station.context.id))).toBe(true);
      expect(station?.stationInsights.delayTrend.length).toBeGreaterThan(0);
      expect(station?.stationInsights.meanAddedDelaySeconds).toBeGreaterThan(0);
    });

    it("uses the same mean added delay for the landing and live station", async () => {
      const adapter = harness.create("healthy");
      const now = new Date();
      const station = await adapter.liveStation("atocha", now);
      const rankings = await adapter.landingStationRankings?.(harness.date, now);
      const rankedStation = rankings?.find((item) => item.id === station?.context.id);
      expect(rankedStation).toBeDefined();
      expect(station?.stationInsights.meanAddedDelaySeconds).toBe(rankedStation?.meanDelaySeconds);
      expect(station?.stationInsights.addedDelaySample).toBe(rankedStation?.sample);
    });

    it("keeps history filters, rankings, finalization and normalized distributions aligned", async () => {
      const adapter = harness.create("healthy");
      const filters = contractFilters(harness.date);
      const network = await adapter.historyNetwork(filters);
      const line = await adapter.historyLine("c1", filters);
      const station = await adapter.historyStation("atocha", filters);
      expect(network.filters).toEqual(filters);
      expect(network.rankings.status).toBe("available");
      expect(line?.rankings).toEqual({ status: "unavailable", reason: "not-supported" });
      expect(station?.rankings).toEqual({ status: "unavailable", reason: "not-supported" });
      expect(["finalized", "processing", "unknown"]).toContain(network.meta.finalization.state);
      expectNormalizedDistribution(network.stats.distribution);
      expect(network.trend.every((point) => point.date >= filters.from && point.date <= filters.to)).toBe(true);
    });

    it("represents matrix availability explicitly", async () => {
      const result = await harness.create("healthy").matrix("c1", harness.date);
      expect(result.status).toBe("available");
      if (result.status === "available") {
        expect(result.matrix.cells.length).toBeGreaterThan(0);
        expect(result.matrix.cells.every((cell) => typeof cell.state === "string")).toBe(true);
      }
    });

    it("uses the same stale and outage semantics", async () => {
      const stale = await harness.create("stale").liveNetwork();
      const outage = await harness.create("outage").liveNetwork();
      expect(stale.meta.source.status).toBe("stale");
      expect(stale.meta.source.freshness.state).toBe("stale");
      expect(outage.meta.source.status).toBe("unavailable");
      expect(outage.meta.source.freshness.state).toBe("unknown");
    });

    it("preserves mixed algorithm provenance", async () => {
      const history = await harness.create("mixed").historyNetwork(contractFilters(harness.date));
      expect(history.meta.provenance.kind).toBe("mixed");
      if (history.meta.provenance.kind === "mixed") expect(history.meta.provenance.versions.length).toBeGreaterThan(1);
    });
  });
}

const fixtureHarness: AdapterHarness = {
  date: "2026-08-24",
  create(scenario) {
    const fixtureScenario = scenario === "mixed" ? "mixed-versions" : scenario;
    return createFixtureAdapter(fixtureScenario);
  },
};

function histogram(index = 15, count = 9): number[] {
  const values = Array.from({ length: 72 }, () => 0);
  values[index] = count;
  return values;
}

function aggregateRow(serviceDate: string, scenario: ContractScenario): RawPostgresRow {
  return {
    service_date: serviceDate,
    scheduled_opportunities: 10,
    valid_delay_observations: 9,
    punctual_count: 7,
    signed_delay_sum: 900,
    canceled_count: 1,
    missing_evidence_count: 1,
    delay_histogram: histogram(),
    aggregate_algorithm_version: "v1",
    aggregate_algorithm_version_max: scenario === "mixed" ? "v2" : "v1",
  };
}

function lineRow(slug = "c1"): RawPostgresRow {
  return { slug, public_code: slug.toUpperCase(), name_es: slug.toUpperCase(), name_en: slug.toUpperCase(), color: "5aa1d8" };
}

function stationRow(id: string, suffix = ""): RawPostgresRow {
  return {
    station_id: "31",
    public_id: id,
    slug_es: `${id}${suffix}`,
    slug_en: `${id}${suffix}`,
    name_es: id === "atocha" ? "Atocha" : "Chamartín",
    name_en: id === "atocha" ? "Atocha" : "Chamartín",
  };
}

function topologyRows(): RawPostgresRow[] {
  const station = (pattern: string, branch: string, direction: 0 | 1, order: number, id: string): RawPostgresRow => ({
    pattern_id: pattern,
    branch_slug: branch,
    direction,
    stop_order: order,
    station_id: id,
    station_slug_es: id,
    station_slug_en: id,
    station_name_es: id === "atocha" ? "Atocha" : "Chamartín",
    station_name_en: id === "atocha" ? "Atocha" : "Chamartín",
  });
  return [
    station("c1-main-0", "main", 0, 1, "chamartin"),
    station("c1-main-0", "main", 0, 2, "atocha"),
    station("c1-main-1", "main", 1, 1, "atocha"),
    station("c1-main-1", "main", 1, 2, "chamartin"),
  ];
}

function vehicleRows(serviceDate: string, capturedAt: string): RawPostgresRow[] {
  const base = {
    captured_at: capturedAt,
    service_date: serviceDate,
    line_slug: "c1",
    public_code: "C1",
    line_name_es: "C1",
    line_name_en: "C1",
    current_stop_sequence: 2,
    latest_stop_delay: 180,
    vehicle_source_at: capturedAt,
    origin_station_id: "chamartin",
    origin_station_slug_es: "chamartin",
    origin_station_slug_en: "chamartin",
    origin_station_name_es: "Chamartín",
    origin_station_name_en: "Chamartín",
    destination_station_id: "atocha",
    destination_station_slug_es: "atocha",
    destination_station_slug_en: "atocha",
    destination_station_name_es: "Atocha",
    destination_station_name_en: "Atocha",
    scheduled_next_arrival_at: `${serviceDate}T08:05:00Z`,
    reported_next_arrival_at: null,
    previous_reported_arrival_at: `${serviceDate}T08:00:30Z`,
    previous_observed_presence_at: `${serviceDate}T08:00:20Z`,
    latest_usable_delay: 180,
    latest_delay_source_at: capturedAt,
  };
  return [
    {
      ...base,
      state_key: "train-stopped",
      source_trip_id: "trip-101",
      vehicle_id: "101",
      current_status: "STOPPED_AT",
      journey_id: 101,
      pattern_id: "c1-main-0",
      direction: 0,
      headsign: "Atocha",
      current_station_id: "atocha",
      current_station_slug_es: "atocha",
      current_station_slug_en: "atocha",
      current_station_name_es: "Atocha",
      current_station_name_en: "Atocha",
      previous_station_id: "chamartin",
      previous_station_slug_es: "chamartin",
      previous_station_slug_en: "chamartin",
      previous_station_name_es: "Chamartín",
      previous_station_name_en: "Chamartín",
      next_station_id: null,
    },
    {
      ...base,
      state_key: "train-moving",
      source_trip_id: "trip-102",
      vehicle_id: "102",
      current_status: "IN_TRANSIT_TO",
      journey_id: 102,
      pattern_id: "c1-main-0",
      direction: 0,
      headsign: "Atocha",
      current_station_id: null,
      previous_station_id: "chamartin",
      previous_station_slug_es: "chamartin",
      previous_station_slug_en: "chamartin",
      previous_station_name_es: "Chamartín",
      previous_station_name_en: "Chamartín",
      next_station_id: "atocha",
      next_station_slug_es: "atocha",
      next_station_slug_en: "atocha",
      next_station_name_es: "Atocha",
      next_station_name_en: "Atocha",
    },
    {
      ...base,
      state_key: "train-unknown",
      source_trip_id: "trip-103",
      vehicle_id: "103",
      current_status: "UNKNOWN",
      journey_id: 103,
      pattern_id: null,
      direction: null,
      headsign: null,
      current_station_id: null,
      previous_station_id: null,
      next_station_id: null,
    },
  ];
}

function stationArrivalRows(serviceDate: string, capturedAt: string, platformFields: RawPostgresRow = { platform_code: "3", reported_platform_code: "7" }): RawPostgresRow[] {
  const movingTrain = vehicleRows(serviceDate, capturedAt).find((row) => row.current_status === "IN_TRANSIT_TO");
  if (movingTrain === undefined) return [];
  return [{
    ...movingTrain,
    target_station_id: "atocha",
    station_scheduled_arrival_at: `${serviceDate}T08:10:00Z`,
    station_expected_arrival_at: `${serviceDate}T08:13:00Z`,
    station_reported_arrival_at: null,
    arrival_source: "train-delay",
    target_stop_sequence: 2,
    ...platformFields,
    following_stations: [],
    last_stopped_station_id: "chamartin",
    last_stopped_station_slug_es: "chamartin",
    last_stopped_station_slug_en: "chamartin",
    last_stopped_station_name_es: "Chamartín",
    last_stopped_station_name_en: "Chamartín",
  }];
}

function matrixRows(serviceDate: string): RawPostgresRow[] {
  return ["chamartin", "atocha"].map((stationId, index) => ({
    service_date: serviceDate,
    journey_id: 101,
    source_trip_id: "trip-101",
    direction: 0,
    stop_sequence: index + 1,
    station_id: stationId,
    station_slug_es: stationId,
    station_slug_en: stationId,
    station_name_es: stationId === "atocha" ? "Atocha" : "Chamartín",
    station_name_en: stationId === "atocha" ? "Atocha" : "Chamartín",
    scheduled_arrival_at: `${serviceDate}T08:0${index}:00Z`,
    renfe_arrival_at: `${serviceDate}T08:0${index}:30Z`,
    selected_delay_seconds: 30,
    evidence_status: "reported_only",
    evidence_selected_captured_at: `${serviceDate}T08:00:00Z`,
  }));
}

const postgresConfig: WebServerConfig = {
  mode: "postgres",
  fixtureScenario: "healthy",
  fixtureScenarioOverridesEnabled: false,
  databaseUrl: "postgres://example.invalid/atodotren",
  databaseSslMode: "verify-full",
  databaseSslCa: null,
  poolMax: 1,
  statementTimeoutMs: 5_000,
};

function postgresHarness(platformFields?: RawPostgresRow): AdapterHarness {
  const date = currentMadridDate();
  return {
    date,
    create(scenario) {
      const capturedAt = scenario === "stale" ? new Date(Date.now() - 10 * 60_000).toISOString() : new Date().toISOString();
      const client: PostgresClient = {
        async query(text, values = []) {
          if (text.includes("api.catalog_search")) return [{ entity_kind: "station", stable_id: "atocha", slug_es: "atocha", slug_en: "atocha", public_code: null, name_es: "Atocha", name_en: "Atocha" }];
          if (text.includes("WITH serving AS")) return [{ line_slug: "c1", station_id: "chamartin", station_slug_es: "chamartin", station_slug_en: "chamartin", station_name_es: "Chamartín", station_name_en: "Chamartín" }];
          if (text.includes("api.schematic_pattern_stop")) return topologyRows();
          if (text.includes("api.live_health")) return scenario === "outage" ? [] : [{ latest_successful_poll_at: capturedAt }];
          if (text.includes("api.upcoming_station_arrivals")) return stationArrivalRows(date, capturedAt, platformFields);
          if (text.includes("api.active_live_vehicle")) return vehicleRows(date, capturedAt);
          if (text.includes("api.service_day_state")) {
            const dates = Array.isArray(values[0]) ? values[0] as string[] : [date];
            return dates.map((serviceDate) => ({ service_date: serviceDate, aggregate_algorithm_version: scenario === "mixed" ? "v2" : "v1", status: "verified", finalized_at: `${serviceDate}T23:00:00Z` }));
          }
          if (text.includes("api.station_added_delay_day")) return [{ id: "atocha", label: "Atocha", slug_es: "atocha", slug_en: "atocha", sample: 42, delay_sum: 1260, punctual_sample: 150, punctual_count: 120 }];
          if (text.includes("api.recent_line_matrix")) return matrixRows(date);
          if (text.includes("SELECT history.station_id, catalog.name_es AS station_name")) return [{ station_id: "atocha", station_name: "Atocha", valid_delay_observations: 150, punctual_count: 120, signed_delay_sum: 9000 }];
          if (text.includes("history.scheduled_hour::text AS hour_id")) return [{ hour_id: "8", hour_label: "08:00", valid_delay_observations: 150, punctual_count: 120, signed_delay_sum: 9000 }];
          if (text.includes("extract(dow FROM history.service_date)::integer AS weekday")) return [{ weekday: 1, scheduled_hour: 8, scheduled_opportunities: 200, valid_delay_observations: 150, signed_delay_sum: 9000 }];
          if (text.includes("AS entity_id") && text.includes("AS entity_label")) return [{ entity_id: "c1", entity_label: "C1", scheduled_opportunities: 200, valid_delay_observations: 150, punctual_count: 120, signed_delay_sum: 9000 }];
          if (text.includes("api.history_segment_hour")) return [{ segment_id: "seg-1", direction: 0, segment_label: "Chamartín → Atocha", valid_delay_observations: 150, signed_delay_sum: 3000 }];
          if (text.includes("GROUP BY history.line_slug")) return [{ line_slug: "c1", public_code: "C1", valid_delay_observations: 150, punctual_count: 120, signed_delay_sum: 9000 }];
          if (text.includes("WITH filtered") && text.includes("SELECT service_date, line_slug")) return [{ line_slug: "c1", ...aggregateRow(date, scenario) }];
          if (text.includes("WITH filtered")) return [aggregateRow(date, scenario)];
          if (text.includes("SELECT sum(valid_delay_observations)::bigint AS valid_delay_observations") && (text.includes("api.history_line_hour") || text.includes("api.history_station_hour"))) {
            return [{ valid_delay_observations: 40, punctual_count: 30, signed_delay_sum: 2400 }];
          }
          if (text.includes("api.history_station_hour")) return [{ line_slug: "c1", scheduled_hour: 8, ...aggregateRow(date, scenario) }];
          if (text.includes("api.active_feed_version")) return [{ feed_version_id: "1", previous_feed_version_id: null }];
      if (text.includes("api.line_catalog")) {
            const slug = typeof values[1] === "string" ? values[1] : null;
            return slug === null || slug === "c1" ? [lineRow("c1")] : [];
          }
          if (text.includes("api.station_catalog")) {
            const key = typeof values[1] === "string" ? values[1] : "atocha";
            return key === "atocha" ? [stationRow("atocha")] : [];
          }
          throw new Error(`Unexpected PostgreSQL contract query: ${text}`);
        },
        close: async () => undefined,
      };
      return createPostgresAdapter(postgresConfig, client);
    },
  };
}

publicDataAdapterContract("fixture", fixtureHarness);
publicDataAdapterContract("postgres", postgresHarness());

it.each([
  { fields: { platform_code: "3", reported_platform_code: "7" }, code: "7" },
  { fields: { platform_code: "3" }, code: null }, // migration 0038: no announced platform
  { fields: { platform_code: "3", reported_platform_code: null }, code: null },
])("only exposes an announced station platform ($code)", async ({ fields, code }) => {
  const station = await postgresHarness(fields).create("healthy").liveStation("atocha");
  expect(station?.trains[0]).toMatchObject({ platformCode: code });
});

it.each([
  { raw: "reported", source: "reported" }, { raw: "stop-delay", source: "reported" },
  { raw: "observed", source: "observed" }, { raw: "train-delay", source: "train-delay" },
  { raw: "schedule", source: "unavailable" },
])("maps arrival source $raw to $source across migration versions", async ({ raw, source }) => {
  const station = await postgresHarness({ arrival_source: raw }).create("healthy").liveStation("atocha");
  expect(station?.trains[0]?.arrivalSource).toBe(source);
  if (source === "unavailable") expect(station?.trains[0]?.probableArrivalAt).toBeNull();
  else expect(station?.trains[0]?.probableArrivalAt).not.toBeNull();
});
