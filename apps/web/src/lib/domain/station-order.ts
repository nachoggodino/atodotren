import type { SchematicPattern, SchematicStop, StationRef } from "./contracts";

export function orderedStops(pattern: SchematicPattern): readonly SchematicStop[] {
  return [...pattern.stops].sort((left, right) => left.order - right.order);
}

export function isOrderedSubsequence(sequence: readonly string[], reference: readonly string[]): boolean {
  let index = 0;
  for (const id of reference) if (id === sequence[index]) index += 1;
  return sequence.length > 0 && index === sequence.length;
}

// A matrix axis is a list of columns, not a physical track. Keep the
// established order and insert missing stops next to their known neighbors.
export function mergeStationSequences(sequences: readonly (readonly StationRef[])[]): readonly StationRef[] {
  const stations: StationRef[] = [];
  const seen = new Set<string>();
  for (const sequence of sequences) {
    for (const [index, station] of sequence.entries()) {
      if (seen.has(station.id)) continue;
      const next = sequence.slice(index + 1).find((candidate) => seen.has(candidate.id));
      const previous = sequence.slice(0, index).reverse().find((candidate) => seen.has(candidate.id));
      const before = previous === undefined ? -1 : stations.findIndex((candidate) => candidate.id === previous.id);
      const after = next === undefined ? stations.length : stations.findIndex((candidate) => candidate.id === next.id);
      stations.splice(after > before ? after : before + 1, 0, station);
      seen.add(station.id);
    }
  }
  return stations;
}
