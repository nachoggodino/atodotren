/** Display-only normalization. GTFS labels, IDs, slugs and search matching stay untouched. */
export function stationDisplayName(name: string): string {
  const short = name.replace(/^Madrid\s*-\s*/iu, "").trim();
  return short || name;
}

export function segmentDisplayName(label: string): string {
  return label.split(" → ").map(stationDisplayName).join(" → ");
}
