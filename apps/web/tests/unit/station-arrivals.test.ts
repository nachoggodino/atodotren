import { describe, expect, it } from "vitest";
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
