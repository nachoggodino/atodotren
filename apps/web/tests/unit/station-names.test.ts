import { describe, expect, it } from "vitest";
import { stationDisplayName, segmentDisplayName } from "@/lib/domain/station-names";

describe("station presentation labels", () => {
  it("removes the redundant Madrid prefix without changing other place names", () => {
    expect(stationDisplayName("Madrid-Nuevos Ministerios")).toBe("Nuevos Ministerios");
    expect(stationDisplayName("Madrid-Chamartín-Clara Campoamor")).toBe("Chamartín-Clara Campoamor");
    expect(stationDisplayName("Asamblea de Madrid-Entrevías")).toBe("Asamblea de Madrid-Entrevías");
    expect(stationDisplayName("Getafe-Centro")).toBe("Getafe-Centro");
  });
  it("shortens both station labels of a segment", () => {
    expect(segmentDisplayName("Madrid-Recoletos → Madrid-Atocha Cercanías")).toBe("Recoletos → Atocha Cercanías");
  });
});
