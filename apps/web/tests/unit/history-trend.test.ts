import { describe, expect, it } from "vitest";
import { completeHistoryTrend, type HistoryTrendPoint } from "@/lib/domain/history-analysis";

describe("history trend calendar", () => {
  it("preserves observations and represents unavailable dates as gaps", () => {
    const observed: HistoryTrendPoint = { date: "2026-12-06", scheduled: 5, observed: 4, punctuality: .75, meanDelaySeconds: 30, medianDelaySeconds: 15, delayedStops: 1, coverage: .8, cancellationRate: 0 };
    const points = completeHistoryTrend([observed], "2026-11-07", "2026-12-06");
    expect(points).toHaveLength(30);
    expect(points[0]).toMatchObject({ date: "2026-11-07", punctuality: null, meanDelaySeconds: null, medianDelaySeconds: null });
    expect(points.at(-1)).toEqual(observed);
  });
});
