import { describe, expect, it } from "vitest";
import { formatDayDuration } from "@/lib/domain/format";
import { tableExplanation } from "@/lib/domain/table-explanations";

describe("landing duration presentation", () => {
  it("uses days for delays of at least 24 hours", () => {
    expect(formatDayDuration(90 * 3600 + 25 * 60, "es")).toBe("3 días 18 horas 25 min");
    expect(formatDayDuration(3600, "en")).toBe("1 hour");
    expect(formatDayDuration(86400, "es")).toBe("1 día 0 horas 0 min");
    expect(formatDayDuration(90000 + 120, "es")).toBe("1 día 1 hora 2 min");
    expect(formatDayDuration(1800, "es")).toBe("30 min");
  });
});

describe("table data explanations", () => {
  it("uses natural language for added delay, recovery and missing data", () => {
    const station = { kind: "station", today: true } as const;
    expect(tableExplanation("es", "Pitis", "added", 240, station)).toBe("La estación de Pitis ha añadido hoy de media 4 minutos al retraso de cada tren, respecto a la parada anterior.");
    expect(tableExplanation("es", "Pitis", "added", -60, station)).toContain("ha recuperado hoy de media 1 minuto");
    expect(tableExplanation("es", "Pitis", "added", null, station)).toContain("No hay suficientes datos de los trenes");
  });
  it("describes the full hour without repeating the selected date range", () => {
    expect(tableExplanation("es", "07:00", "mean", 250, { kind: "hour" })).toBe("Los trenes que circulaban entre las 7:00 y las 7:59 han sufrido un retraso medio de 4 minutos y 10 segundos por parada.");
  });
  it("explains punctuality using the actual punctual percentage and correct unit", () => {
    const stop = tableExplanation("es", "C1", "punctuality", .72, { kind: "line" });
    expect(stop).toContain("72% de las veces con un retraso de 2 minutos o menos");
    expect(stop).toContain("a las paradas");
    expect(tableExplanation("es", "C1", "punctuality", .72, { kind: "line", unit: "journeys" })).toContain("al final de sus trayectos");
    expect(tableExplanation("en", "C1", "coverage", .6, { kind: "line" })).toContain("60% of scheduled stops");
  });
});
