import { describe, expect, it } from "vitest";
import { rankLandingLines } from "@/lib/domain/landing-rankings";
import { summaryFromAggregateRows } from "@/lib/server/postgres/stats";
import { currentStopSummaryQuery, stopSummaryQuery } from "@/lib/server/postgres/stop-summary-query";
import { createFixtureAdapter } from "@/lib/fixtures/scenarios";
import type { LinePerformance } from "@/lib/domain/contracts";

describe("stop-call punctuality", () => {
  it("counts all 28 stops, not just the punctual destination", () => {
    const stats = summaryFromAggregateRows([{ serviceDate: "2026-12-07", scheduled: 28, observed: 28, punctual: 20, signedDelaySum: 8 * 180, canceled: 0, missing: 0, histogram: Array.from({ length: 72 }, (_, i) => i === 11 ? 20 : i === 17 ? 8 : 0), algorithmVersions: ["v1"] }]);
    const line: LinePerformance = { id: "line-c7", slug: "c7", code: "C7", color: "red", name: { es: "C7", en: "C7" }, activeTrains: 1, stats: { status: "available", value: stats } };
    expect(stats.punctuality).toBe(20 / 28);
    expect(rankLandingLines([line])).toEqual([{ id: "c7", label: "C7", sample: 28, meanDelaySeconds: 51, punctuality: 20 / 28 }]);
  });
  it("uses stop-call summaries for unfiltered history and live line metrics", () => {
    const filters = { from: "2026-12-07", to: "2026-12-07", weekdays: [], hour: null, direction: null };
    expect(stopSummaryQuery("line", filters, "c7")).toEqual(currentStopSummaryQuery(filters.from, "c7"));
    expect(stopSummaryQuery("line", filters, "c7").sql).toContain("api.history_station_hour");
    expect(stopSummaryQuery("network", filters).sql).toContain("api.history_network_hour");
    expect(currentStopSummaryQuery(filters.from).sql).toContain("GROUP BY service_date, line_slug");
  });
  it("uses the same fixture punctuality and sample as the live line", async () => {
    const adapter = createFixtureAdapter("healthy");
    const overview = await adapter.landingOverview();
    expect(overview.lineRankings).toHaveLength(5);
    for (const ranking of overview.lineRankings) {
      const live = await adapter.liveLine(ranking.id);
      expect(ranking.punctuality).toBe(live?.stats.punctuality);
      expect(ranking.sample).toBe(live?.stats.observed);
    }
  });
});
