import { describe, expect, it } from "vitest";
import { rankLandingLines } from "@/lib/domain/landing-rankings";

describe("landing line ranking", () => {
  it("uses the current Directo journey punctuality, ranks all candidates and preserves stop delay", () => {
    const candidates = Array.from({ length: 7 }, (_, index) => ({ id: `c${index + 1}`, label: `C${index + 1}`, sample: 1253, meanDelaySeconds: 326 }));
    const live = candidates.map((line, index) => ({ id: line.id, punctuality: index === 6 ? 8 / 52 : .8 - index * .05 }));
    const ranked = rankLandingLines(candidates, live);
    expect(ranked).toHaveLength(5);
    expect(ranked[0]).toEqual({ ...candidates[6], punctuality: 8 / 52 });
    expect(rankLandingLines(candidates, [{ id: "c7", punctuality: null }])).toEqual([]);
  });
});
