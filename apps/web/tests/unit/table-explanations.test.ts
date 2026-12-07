import { describe, expect, it } from "vitest";
import { formatDayDuration } from "@/lib/domain/format";
import { tableExplanation } from "@/lib/domain/table-explanations";

describe("landing duration presentation", () => {
  it("uses days for delays of at least 24 hours", () => {
    expect(formatDayDuration(90 * 3600 + 25 * 60, "es")).toBe("3 d 18 h 25 min");
    expect(formatDayDuration(3600, "en")).toBe("1 h");
    expect(formatDayDuration(86400, "es")).toBe("1 d 0 h 0 min");
  });
});

describe("table data explanations", () => {
  it("distinguishes added delay from recovered time and missing data", () => {
    expect(tableExplanation("es", "Pitis", "added", 240, true)).toContain("se han añadido de media 4 m 00 s");
    expect(tableExplanation("es", "Pitis", "added", -60, true)).toContain("se han recuperado");
    expect(tableExplanation("es", "Pitis", "added", null, true)).toContain("no hay evidencia suficiente");
  });
});
