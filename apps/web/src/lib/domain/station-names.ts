/** Explicit presentation aliases only: GTFS labels, IDs, slugs and search matching stay untouched. */
const STATION_DISPLAY_ALIASES: ReadonlyMap<string, string> = new Map([
  ["Alcobendas-San Sebastián de los Reyes", "Alcobendas-S.S. de los Reyes"],
  ["Maestra Justa Freire-Polidep. Aluche", "M. Justa Freire-Polidep. Aluche"],
  ["Santa María de la Alameda-Peguerinos", "S. M.ª de la Alameda-Peguerinos"],
  ["El Barrial-Centro Comercial Pozuelo", "El Barrial-C.C. Pozuelo"],
  ["Universidad Pontificia de Comillas", "U.P. de Comillas"],
  ["Chamartín-Clara Campoamor", "Chamartín"],
  ["Chamartín Clara Campoamor", "Chamartín"],
  ["Alcalá de Henares", "Alcalá de H."],
  ["Alcalá de Henares-Universidad", "Alcalá de H.-Univ."],
  ["Villalba de Guadarrama", "Villalba"],
  ["San Cristóbal de los Ángeles", "S. Cristóbal de los Ángeles"],
  ["San Cristóbal Industrial", "S. Cristóbal Industrial"],
  ["Atocha Cercanías", "Atocha"],
  ["San Fernando de Henares", "S. Fernando de Henares"],
  ["Universidad-Cantoblanco", "Univ.-Cantoblanco"],
  ["San José de Valderas", "S. José de Valderas"],
  ["Méndez Álvaro P.V.", "Méndez Álvaro"],
]);

export function stationDisplayName(name: string): string {
  const short = name.replace(/^Madrid\s*-\s*/iu, "").trim() || name;
  return STATION_DISPLAY_ALIASES.get(short) ?? short;
}

export function segmentDisplayName(label: string): string {
  return label.split(" → ").map(stationDisplayName).join(" → ");
}
