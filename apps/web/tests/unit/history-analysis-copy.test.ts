import { describe, expect, it } from "vitest";
import { formatHistorySampleCount } from "@/components/history/history-analysis-copy";

describe("Explore sample labels", () => {
  it.each([
    [0, "0 muestras", "0 samples"],
    [1, "1 muestra", "1 sample"],
    [2, "2 muestras", "2 samples"],
  ] as const)("pluralizes a sample count of %i in both languages", (count, es, en) => {
    expect(formatHistorySampleCount(count, "es")).toBe(es);
    expect(formatHistorySampleCount(count, "en")).toBe(en);
  });
});
