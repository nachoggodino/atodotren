import { describe, expect, it } from "vitest";
import { canonicalLineSlug, fallbackLineColor, lineSurfaceColor, MADRID_NETWORK } from "@/lib/domain/network";

describe("Madrid network presentation catalog", () => {
  it("owns the quick-line codes, order and colors in one catalog", () => {
    expect(MADRID_NETWORK.lines.map(({ code }) => code)).toEqual(["C1", "C2", "C3", "C4", "C5", "C7", "C8", "C9", "C10"]);
    expect(new Set(MADRID_NETWORK.lines.map(({ slug }) => slug)).size).toBe(MADRID_NETWORK.lines.length);
    for (const line of MADRID_NETWORK.lines) expect(fallbackLineColor(line.slug)).toBe(line.color);
  });

  it("uses the parent line palette for secondary branches", () => {
    expect(canonicalLineSlug("C4b")).toBe("c4");
    expect(canonicalLineSlug("c8a")).toBe("c8");
    expect(fallbackLineColor("c4b")).toBe(fallbackLineColor("c4"));
    expect(lineSurfaceColor("c8a")).toBe(lineSurfaceColor("c8"));
  });
});
