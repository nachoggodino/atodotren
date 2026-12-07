import { describe, expect, it } from "vitest";
import { stationDisplayName, segmentDisplayName } from "@/lib/domain/station-names";

describe("station presentation labels", () => {
  it("removes the redundant Madrid prefix without changing other place names", () => {
    expect(stationDisplayName("Madrid-Nuevos Ministerios")).toBe("Nuevos Ministerios");
    expect(stationDisplayName("Madrid-Chamartín-Clara Campoamor")).toBe("Chamartín");
    expect(stationDisplayName("Asamblea de Madrid-Entrevías")).toBe("Asamblea de Madrid-Entrevías");
    expect(stationDisplayName("Getafe-Centro")).toBe("Getafe-Centro");
  });
  it("uses explicit display aliases and preserves other geographic qualifiers", () => {
    expect(stationDisplayName("Alcobendas-San Sebastián de los Reyes")).toBe("Alcobendas-S.S. de los Reyes");
    expect(stationDisplayName("Santa María de la Alameda-Peguerinos")).toBe("S. M.ª de la Alameda-Peguerinos");
    expect(stationDisplayName("Maestra Justa Freire-Polidep. Aluche")).toBe("M. Justa Freire-Polidep. Aluche");
    expect(stationDisplayName("Alcalá de Henares")).toBe("Alcalá de H.");
    expect(stationDisplayName("Alcalá de Henares-Universidad")).toBe("Alcalá de H.-Univ.");
    expect(stationDisplayName("El Barrial-Centro Comercial Pozuelo")).toBe("El Barrial-C.C. Pozuelo");
    expect(stationDisplayName("Universidad Pontificia de Comillas")).toBe("U.P. de Comillas");
    expect(stationDisplayName("San Cristóbal de los Ángeles")).toBe("S. Cristóbal de los Ángeles");
    expect(stationDisplayName("San Cristóbal Industrial")).toBe("S. Cristóbal Industrial");
    expect(stationDisplayName("Villalba de Guadarrama")).toBe("Villalba");
    expect(stationDisplayName("Méndez Álvaro P.V.")).toBe("Méndez Álvaro");
  });
  it("shortens both station labels of a segment", () => {
    expect(segmentDisplayName("Madrid-Recoletos → Madrid-Atocha Cercanías")).toBe("Recoletos → Atocha");
  });
});
