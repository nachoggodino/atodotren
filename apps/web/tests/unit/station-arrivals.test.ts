import { describe, expect, it } from "vitest";
import { parseStationArrivalFilters, writeStationArrivalFilters } from "@/lib/domain/station-arrival-filters";
import { remainingStationMinutes } from "@/lib/domain/station-arrivals";

describe("station arrival countdown", () => {
  const arrival = "2026-12-16T12:05:00Z";
  const at = Date.parse(arrival);
  it.each<[number, number | null]>([[at - 61_000, 2], [at - 1_000, 1], [at, 0], [at + 1, null]])("handles remaining time at %s", (now, expected) => {
    expect(remainingStationMinutes(arrival, now)).toBe(expected);
  });
  it("does not display absent or invalid estimates as zero", () => {
    expect(remainingStationMinutes(null, at)).toBeNull();
    expect(remainingStationMinutes("invalid", at)).toBeNull();
  });
});

describe("station arrival filter parameters", () => {
  it("normalizes line selection for shared cache keys and preserves unrelated query params", () => {
    const params = new URLSearchParams("lines=c7,c2,c7&stop=10002&scenario=healthy");
    const filters = parseStationArrivalFilters(params);
    expect(filters).toEqual({ lineSlugs: ["c2", "c7"], followingStationId: "10002" });
    writeStationArrivalFilters(params, filters);
    expect(params.get("lines")).toBe("c2,c7");
    expect(params.get("scenario")).toBe("healthy");
    writeStationArrivalFilters(params, { lineSlugs: [], followingStationId: null });
    expect(params.toString()).toBe("scenario=healthy");
  });

  it.each(["lines=c2,,c7", "lines=c2&lines=c7", "stop=10002%27", "lines=" + Array(21).fill("c1").join(",")])("rejects malformed or oversized filters (%s)", (query) => {
    expect(() => parseStationArrivalFilters(new URLSearchParams(query))).toThrow("Invalid station arrival filters");
  });
});
