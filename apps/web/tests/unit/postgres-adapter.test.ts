import { describe, expect, it, vi } from "vitest";
import type { WebServerConfig } from "@/lib/server/config";
import { createPostgresAdapter } from "@/lib/server/postgres-adapter";
import type { PostgresClient, RawPostgresRow } from "@/lib/server/postgres/client";
import { parseJourneyRow, parseMatrixRow } from "@/lib/server/postgres/row-parser";
import { medianFromHistogram, normalizeHistogram } from "@/lib/server/postgres/stats";

const config: WebServerConfig = {
  mode: "postgres",
  fixtureScenario: "healthy",
  fixtureScenarioOverridesEnabled: false,
  databaseUrl: "postgres://example.invalid/atodotren",
  databaseSslMode: "verify-full",
  databaseSslCa: null,
  poolMax: 1,
  statementTimeoutMs: 5_000,
};

function histogram(index: number, count = 1): number[] {
  const values = Array.from({ length: 72 }, () => 0);
  values[index] = count;
  return values;
}

function aggregateRow(serviceDate = "2026-08-20"): RawPostgresRow {
  return {
    service_date: serviceDate,
    scheduled_opportunities: 10,
    valid_delay_observations: 9,
    punctual_count: 8,
    signed_delay_sum: 90,
    canceled_count: 0,
    missing_evidence_count: 1,
    delay_histogram: histogram(15, 9),
    aggregate_algorithm_version: "v1",
    aggregate_algorithm_version_max: "v1",
  };
}

function journeyRow(journeyId: string | number): RawPostgresRow {
  return {
    service_date: "2026-08-20",
    journey_id: journeyId,
    source_trip_id: "trip",
    line_slug: "c1",
    public_code: "C1",
    direction: 0,
    station_id: "atocha",
    station_name_es: "Atocha",
    station_name_en: "Atocha",
    scheduled_arrival_at: "2026-08-20T08:00:00Z",
    renfe_arrival_at: null,
    selected_delay_seconds: null,
    first_stopped_presence_at: null,
    evidence_status: "reported_only",
    evidence_selected_captured_at: null,
    canonical_algorithm_version: "v1",
  };
}

function client(query: PostgresClient["query"]): PostgresClient {
  return { query, close: async () => undefined };
}

describe("PostgreSQL domain mapping", () => {
  it("maps landing station deltas with separate stop punctuality denominator", async () => {
    const query = vi.fn<PostgresClient["query"]>().mockResolvedValue([
      { id: "pitis", label: "Madrid-Pitis", slug_es: "pitis", slug_en: "pitis", sample: "20", delay_sum: "1600", punctual_sample: "25", punctual_count: "10" },
    ]);
    const adapter = createPostgresAdapter(config, client(query));
    const now = new Date("2026-12-07T12:00:00Z");
    const rankings = await adapter.landingStationRankings?.("2026-12-07", now);
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0]?.[1]).toEqual(["madrid", "2026-12-07", now.toISOString()]);
    expect(rankings).toEqual([{ id: "pitis", label: "Pitis", slug: { es: "pitis", en: "pitis" }, sample: 20, meanDelaySeconds: 80, punctuality: .4 }]);
  });

  it("normalizes the 72-bin h30-v1 histogram before React sees it", () => {
    const values = histogram(0, 2);
    values[1] = 3;
    values[15] = 4;
    values[71] = 5;
    expect(medianFromHistogram(values)).toBe(135);
    const normalized = normalizeHistogram(values);
    expect(normalized).toHaveLength(6);
    expect(normalized.reduce((sum, bucket) => sum + bucket.count, 0)).toBe(14);
    expect(normalized.find((bucket) => bucket.id === "delay-15-plus")?.count).toBe(5);
  });

  it("rejects unknown evidence enum values instead of casting them", () => {
    expect(() => parseJourneyRow({ ...journeyRow(1), evidence_status: "invented" })).toThrow(/invalid evidence_status/);
  });

  it("preserves bigint journey identifiers without Number coercion", () => {
    expect(parseJourneyRow(journeyRow("9223372036854775807")).journeyId).toBe("9223372036854775807");
  });

  it("accepts matrix journeys whose feed does not provide a direction", () => {
    expect(parseMatrixRow({
      service_date: "2026-08-20",
      journey_id: 1,
      source_trip_id: "trip",
      direction: null,
      stop_sequence: 1,
      station_id: "atocha",
      station_slug_es: "atocha",
      station_slug_en: "atocha",
      station_name_es: "Atocha",
      station_name_en: "Atocha",
      scheduled_arrival_at: "2026-08-20T08:00:00Z",
      renfe_arrival_at: null,
      selected_delay_seconds: null,
      evidence_status: "pending",
      evidence_selected_captured_at: null,
    }).direction).toBeNull();
  });

  it("uses the public station ID for all live station reads", async () => {
    const adapter = createPostgresAdapter(config, client(async (text, values = []) => {
      if (text.includes("api.station_added_delay_day")) return [
        { id: "other", label: "Other", slug_es: "other", slug_en: "other", sample: 20, delay_sum: 1200, punctual_sample: 20, punctual_count: 12 },
        { id: "18000", label: "Atocha", slug_es: "atocha", slug_en: "atocha", sample: 6, delay_sum: 180, punctual_sample: 9, punctual_count: 8 },
      ];
      if (text.includes("api.station_catalog")) return [{ station_id: "31", public_id: "18000", slug_es: "18000", slug_en: "18000", name_es: "Atocha", name_en: "Atocha" }];
      if (text.includes("api.upcoming_station_arrivals")) {
        expect(values[1]).toBe("18000");
        expect(text).toContain("api.upcoming_station_arrivals_filtered");
        expect(values.slice(4)).toEqual([["c2", "c7"], "10002"]);
        return [];
      }
      if (text.includes("api.history_station_hour")) {
        expect(values[1]).toBe("18000");
        return text.includes("SELECT *") ? [{ ...aggregateRow(String(values[2])), scheduled_hour: 8 }] : [];
      }
      if (text.includes("api.live_health")) return [];
      if (text.includes("WITH serving AS")) return [];
      if (text.includes("api.active_feed_version")) return [{ feed_version_id: "1", previous_feed_version_id: null }];
      if (text.includes("api.line_catalog") || text.includes("api.service_day_state")) return [];
      throw new Error(`Unexpected query: ${text}`);
    }));

    const station = await adapter.liveStation("18000", undefined, { lineSlugs: ["c2", "c7"], followingStationId: "10002" });
    expect(station?.context.id).toBe("18000");
    expect(station?.stats.observed).toBe(9);
    expect(station?.stationInsights.meanAddedDelaySeconds).toBe(30);
    expect(station?.stationInsights.addedDelaySample).toBe(6);
  });

  it("shares static options and summary across filters, without pretending to filter on a pre-0041 database", async () => {
    let summaryReads = 0;
    let topologyReads = 0;
    let boardReads = 0;
    const adapter = createPostgresAdapter(config, client(async (text) => {
      if (text.includes("api.station_added_delay_day")) return [];
      if (text.includes("api.station_catalog")) return [{ public_id: "atocha", slug_es: "atocha", slug_en: "atocha", name_es: "Atocha", name_en: "Atocha" }];
      if (text.includes("api.upcoming_station_arrivals_filtered")) throw Object.assign(new Error("function api.upcoming_station_arrivals_filtered does not exist"), { code: "42883" });
      if (text.includes("api.upcoming_station_arrivals")) { boardReads++; return []; }
      if (text.includes("WITH serving AS")) {
        topologyReads++;
        return [{ line_slug: "c1", station_id: "10002", station_slug_es: "10002", station_slug_en: "10002", station_name_es: "Pozuelo", station_name_en: "Pozuelo" }];
      }
      if (text.includes("api.history_station_hour")) { if (text.includes("SELECT *")) summaryReads++; return []; }
      if (text.includes("api.active_feed_version")) return [{ feed_version_id: "1", previous_feed_version_id: null }];
      if (text.includes("api.line_catalog") || text.includes("api.live_health") || text.includes("api.service_day_state")) return [];
      throw new Error(`Unexpected query: ${text}`);
    }));
    const now = new Date();
    const unfiltered = await adapter.liveStation("atocha", now);
    const filtered = await adapter.liveStation("atocha", now, { lineSlugs: ["c1"], followingStationId: "10002" });
    expect(filtered?.arrivalFiltersAvailable).toBe(false);
    expect(filtered?.trains).toEqual([]);
    expect(filtered?.arrivalFilterOptions).toEqual(unfiltered?.arrivalFilterOptions);
    expect(filtered?.arrivalFilterOptions.followingStations[0]?.id).toBe("10002");
    expect([summaryReads, topologyReads, boardReads]).toEqual([1, 1, 1]);
  });

  it.each([{ sum: -95, sample: 4, mean: -24 }, { sum: 0, sample: 6, mean: 0 }, { sum: 0, sample: 0, mean: null }])("preserves signed mean station-added delay ($sum / $sample)", async ({ sum, sample, mean }) => {
    const adapter = createPostgresAdapter(config, client(async (text) => {
      if (text.includes("api.station_added_delay_day")) return sample === 0 ? [] : [{ id: "atocha", label: "Atocha", slug_es: "atocha", slug_en: "atocha", sample, delay_sum: sum, punctual_sample: 4, punctual_count: 2 }];
      if (text.includes("api.station_catalog")) return [{ public_id: "atocha", slug_es: "atocha", slug_en: "atocha", name_es: "Atocha", name_en: "Atocha" }];
      if (text.includes("api.history_station_hour")) return [];
      if (text.includes("api.live_health")) return [];
      if (text.includes("api.upcoming_station_arrivals")) return [];
      if (text.includes("WITH serving AS")) return [];
      if (text.includes("api.active_feed_version")) return [{ feed_version_id: "1", previous_feed_version_id: null }];
      if (text.includes("api.line_catalog")) return [];
      if (text.includes("api.service_day_state")) return [];
      throw new Error(`Unexpected query: ${text}`);
    }));

    const station = await adapter.liveStation("atocha");
    expect(station?.stationInsights.totalAddedDelaySeconds).toBe(sum);
    expect(station?.stationInsights.meanAddedDelaySeconds).toBe(mean);
  });

  it("applies weekday, hour range and direction in SQL and does not use a silent history LIMIT", async () => {
    const calls: string[] = [];
    const adapter = createPostgresAdapter(config, client(async (text) => {
      calls.push(text);
      if (text.includes("SELECT history.line_slug, catalog.public_code")) return [{ line_slug: "c1", public_code: "C1", valid_delay_observations: 100, punctual_count: 80, signed_delay_sum: 12000 }];
      if (text.includes("SELECT history.station_id, catalog.name_es AS station_name")) return [];
      if (text.includes("history.scheduled_hour::text AS hour_id")) return [];
      if (text.includes("extract(dow FROM history.service_date)::integer AS weekday")) return [];
      if (text.includes("AS entity_id") && text.includes("AS entity_label")) return [];
      if (text.includes("WITH filtered") && text.includes("api.history_network_hour")) return [aggregateRow()];
      if (text.includes("api.service_day_state")) return [{ service_date: "2026-08-20", aggregate_algorithm_version: "v1", status: "verified", finalized_at: "2026-08-21T02:00:00Z" }];
      throw new Error(`Unexpected query: ${text}`);
    }));
    const result = await adapter.historyNetwork({ from: "2026-08-20", to: "2026-08-20", weekdays: [4], hour: 8, hourTo: 10, direction: 1 });
    const aggregateSql = calls.find((text) => text.includes("WITH filtered")) ?? "";
    expect(aggregateSql).toContain("extract(dow FROM service_date)");
    expect(aggregateSql).toContain("scheduled_hour BETWEEN");
    expect(aggregateSql).toContain("direction");
    expect(aggregateSql).not.toMatch(/LIMIT\s+\d+/i);
    expect(result.rankings.status).toBe("available");
    expect(result.meta.finalization.state).toBe("finalized");
  });

  it("builds all Explore trend metrics from stop-call aggregates", async () => {
    const calls: string[] = [];
    const adapter = createPostgresAdapter(config, client(async (text) => {
      calls.push(text);
      if (text.includes("FROM api.history_station_hour AS history")) return [{ ...aggregateRow(), valid_delay_observations: 9, punctual_count: 6, signed_delay_sum: 900 }];
      throw new Error(`Unexpected query: ${text}`);
    }));
    expect(adapter.historyTrend).toBeDefined();
    const trend = await adapter.historyTrend?.(
      { kind: "line", key: "c1" },
      { from: "2026-08-20", to: "2026-08-20", weekdays: [4], hour: 6, hourTo: 9, direction: 1 },
    );
    expect(calls[0]).toContain("api.history_station_hour");
    expect(calls[0]).toContain("history.line_slug");
    expect(calls[0]).toContain("scheduled_hour BETWEEN");
    expect(trend?.[0]).toMatchObject({ observed: 9, delayedStops: 3, meanDelaySeconds: 100, medianDelaySeconds: 135 });
  });

  it("returns bounded multi-metric Explore heatmap cells without raw-detail reads", async () => {
    const calls: string[] = [];
    const adapter = createPostgresAdapter(config, client(async (text) => {
      calls.push(text);
      if (text.includes("FROM api.history_station_hour AS history")) return [{
        ...aggregateRow(),
        x_key: "8",
        x_label: "8h",
        x_order: 8,
        y_key: "1",
        y_label: "1",
        y_order: 1,
        valid_delay_observations: 9,
        punctual_count: 6,
        signed_delay_sum: 900,
        canceled_count: 1,
      }];
      throw new Error(`Unexpected query: ${text}`);
    }));
    expect(adapter.historyHeatmap).toBeDefined();
    const heatmap = await adapter.historyHeatmap?.({
      context: { kind: "network", key: "madrid" },
      filters: { from: "2026-08-20", to: "2026-08-24", weekdays: [1, 2, 3, 4, 5], hour: 6, hourTo: 9, direction: null },
      type: "station-hour",
      lineSlug: "c1",
      direction: 1,
    });
    const sql = calls[0] ?? "";
    expect(sql).toContain("api.history_station_hour");
    expect(sql).toContain("history.line_slug");
    expect(sql).toContain("scheduled_hour BETWEEN");
    expect(sql).toContain("history.direction");
    expect(sql).not.toContain("core.journey_stop");
    expect(heatmap?.cells[0]).toMatchObject({ observed: 9, meanDelaySeconds: 100, medianDelaySeconds: 135, cancellationRate: 0.1 });
  });

  it("detects the matrix public-contract hard bound instead of treating 6000 rows as complete", async () => {
    const adapter = createPostgresAdapter(config, client(async (text) => {
      if (text.includes("api.active_feed_version")) return [{ feed_version_id: "1", previous_feed_version_id: null }];
      if (text.includes("api.line_catalog")) return [{ slug: "c1", public_code: "C1", name_es: "C1", name_en: "C1", color: "5aa1d8" }];
      if (text.includes("api.recent_line_matrix")) return Array.from({ length: 6000 }, () => ({}));
      throw new Error(`Unexpected query: ${text}`);
    }));
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-08-24T12:00:00Z"));
      await expect(adapter.matrix("c1", "2026-08-24")).resolves.toEqual({ status: "failed", reason: "result-too-large" });
    } finally {
      vi.useRealTimers();
    }
  });

  const topology = (pattern: string, direction: 0 | 1, stationIds: readonly string[]): RawPostgresRow[] =>
    stationIds.map((stationId, index) => ({
      pattern_id: pattern, branch_slug: "main", direction, stop_order: index + 1,
      station_id: stationId, station_slug_es: stationId, station_slug_en: stationId,
      station_name_es: stationId, station_name_en: stationId,
    }));
  const matrixRows = (stationIds: readonly string[], direction: 0 | 1 | null, serviceDate = "2026-08-24"): RawPostgresRow[] =>
    stationIds.map((stationId, index) => ({
      service_date: serviceDate, journey_id: 101, source_trip_id: "trip-101", direction, stop_sequence: index + 1,
      station_id: stationId, station_slug_es: stationId, station_slug_en: stationId,
      station_name_es: stationId, station_name_en: stationId,
      scheduled_arrival_at: `${serviceDate}T08:0${index}:00Z`, renfe_arrival_at: null,
      selected_delay_seconds: null, evidence_status: "pending", evidence_selected_captured_at: null,
    }));
  async function loadMatrix(scheduledRows: RawPostgresRow[], staticRows: RawPostgresRow[], date = "2026-08-24") {
    const query = vi.fn(async (text: string) => {
      if (text.includes("api.active_feed_version")) return [{ feed_version_id: "1", previous_feed_version_id: null }];
      if (text.includes("api.line_catalog")) return [{ slug: "c1", public_code: "C1", name_es: "C1", name_en: "C1", color: "5aa1d8" }];
      if (text.includes("api.recent_line_matrix")) return scheduledRows;
      if (text.includes("api.schematic_pattern_stop")) return staticRows;
      if (text.includes("api.service_day_state")) return [];
      throw new Error(`Unexpected query: ${text}`);
    });
    const adapter = createPostgresAdapter(config, client(query));
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-08-24T12:00:00Z"));
      const result = await adapter.matrix("c1", date);
      if (result.status !== "available") throw new Error("Expected available matrix");
      return { matrix: result.matrix, query };
    } finally {
      vi.useRealTimers();
    }
  }

  it("infers a unique direction from an interior partial journey and keeps the static axis", async () => {
    const { matrix } = await loadMatrix(matrixRows(["atocha", "nuevos"], null), [
      ...topology("forward", 0, ["chamartin", "atocha", "nuevos", "sol"]),
      ...topology("reverse", 1, ["sol", "nuevos", "atocha", "chamartin"]),
    ]);
    expect(matrix.journeys[0]?.direction).toMatchObject({ id: 0, to: null });
    expect(matrix.stationsByDirection?.[0]?.map((station) => station.id)).toEqual(["chamartin", "atocha", "nuevos", "sol"]);
  });

  it("keeps ambiguous directions unknown even if several patterns match", async () => {
    const { matrix } = await loadMatrix(matrixRows(["atocha", "nuevos"], null), [
      ...topology("forward", 0, ["chamartin", "atocha", "nuevos"]),
      ...topology("reverse", 1, ["atocha", "nuevos", "sol"]),
    ]);
    expect(matrix.journeys[0]?.direction).toBeNull();
    expect(matrix.stationsByDirection?.unknown?.map((station) => station.id)).toEqual(["atocha", "nuevos"]);
    expect(matrix.cells).toHaveLength(2);
  });

  it("keeps conflicting reported directions unknown instead of guessing", async () => {
    const rows = matrixRows(["atocha", "nuevos"], 0);
    rows[1] = { ...rows[1], direction: 1 };
    const { matrix } = await loadMatrix(rows, topology("forward", 0, ["atocha", "nuevos"]));
    expect(matrix.journeys[0]?.direction).toBeNull();
  });

  it("builds columns from ordered journey stops when its direction has no static pattern", async () => {
    const { matrix } = await loadMatrix(matrixRows(["nuevos", "atocha"], 1), topology("forward", 0, ["atocha", "nuevos"]));
    expect(matrix.stationsByDirection?.[1]?.map((station) => station.id)).toEqual(["nuevos", "atocha"]);
  });

  it("shares static reads and refreshes them after the active feed changes", async () => {
    let feed = "1";
    const query = vi.fn(async (sql: string) => {
      if (sql.includes("api.active_feed_version")) return [{ feed_version_id: feed, previous_feed_version_id: null }];
      if (sql.includes("api.line_catalog")) return [{ slug: "c1", public_code: "C1", name_es: "C1", name_en: "C1", color: "000000" }];
      if (sql.includes("api.schematic_pattern_stop_versioned")) return topology("pattern-" + feed, 0, ["atocha", "nuevos"]);
      throw new Error("Unexpected query: " + sql);
    });
    const adapter = createPostgresAdapter(config, client(query));
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2026-08-24T12:00:00Z"));
      const [catalog, first] = await Promise.all([adapter.lineCatalog(), adapter.lineDirections!("c1")]);
      expect(catalog[0]?.color).toBe("#75b6e0");
      expect(first).toHaveLength(1);
      await adapter.lineCatalog();
      await adapter.lineDirections!("c1");
      expect(query.mock.calls.filter(([sql]) => sql.includes("api.line_catalog"))).toHaveLength(1);
      expect(query.mock.calls.filter(([sql]) => sql.includes("api.schematic_pattern_stop_versioned"))).toHaveLength(1);
      feed = "2";
      vi.setSystemTime(new Date("2026-08-24T13:00:00Z"));
      await adapter.lineCatalog();
      await adapter.lineDirections!("c1");
      expect(query.mock.calls.filter(([sql]) => sql.includes("api.line_catalog"))).toHaveLength(2);
      expect(query.mock.calls.filter(([sql]) => sql.includes("api.schematic_pattern_stop_versioned"))).toHaveLength(2);
    } finally { vi.useRealTimers(); }
  });

  it("uses the actual historical feed and pattern identity instead of guessing a direction", async () => {
    const date = "2026-08-23";
    const rows = matrixRows(["atocha"], null, date).map((row) => ({ ...row, pattern_id: "old-pattern", feed_version_id: "7" }));
    const { matrix, query } = await loadMatrix(rows, topology("old-pattern", 1, ["old-stop", "atocha", "terminal"]), date);
    expect(matrix.journeys[0]?.direction).toMatchObject({ id: 1, to: { id: "terminal" } });
    expect(query.mock.calls.some(([sql]) => sql.includes("api.schematic_pattern_stop_versioned"))).toBe(true);
    expect(matrix.stationsByDirection?.[1]?.map((station) => station.id)).toEqual(["old-stop", "atocha", "terminal"]);
  });

  it("does not apply the current topology to historical service dates", async () => {
    const date = "2026-08-23";
    const { matrix, query } = await loadMatrix(matrixRows(["old-stop", "atocha"], 0, date), topology("current", 0, ["new-stop", "atocha"]), date);
    expect(matrix.stations.map((station) => station.id)).toEqual(["old-stop", "atocha"]);
    expect(query.mock.calls.some(([sql]) => sql.includes("api.schematic_pattern_stop"))).toBe(false);
  });
});
