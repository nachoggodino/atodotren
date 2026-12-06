import type { DirectionId, SchematicPattern, SchematicStop, TrainDetail } from "./contracts";

export interface PlottedStop extends SchematicStop {
  readonly x: number;
  readonly y: number;
}

export interface PlottedPattern {
  readonly pattern: SchematicPattern;
  readonly stops: readonly PlottedStop[];
  readonly axisStops: readonly PlottedStop[];
  readonly stopByStation: ReadonlyMap<string, PlottedStop>;
  readonly destinationLabelY: number;
}

export interface TrainPoint {
  readonly x: number;
  readonly y: number;
  readonly patternId: string;
}

const STOP_SPACING = 88;
const PATTERN_SPACING = 108;
const ORIGIN_X = 58;
const ORIGIN_Y = 52;
const DESTINATION_LABEL_OFFSET_Y = 24;

function orderedStops(pattern: SchematicPattern): readonly SchematicStop[] {
  return [...pattern.stops].sort((left, right) => left.order - right.order);
}

export function canonicalStopsByDirection(patterns: readonly SchematicPattern[]): ReadonlyMap<DirectionId, readonly SchematicStop[]> {
  const grouped = new Map<DirectionId, SchematicPattern[]>();
  for (const pattern of patterns) grouped.set(pattern.direction.id, [...(grouped.get(pattern.direction.id) ?? []), pattern]);

  const canonical = new Map<DirectionId, readonly SchematicStop[]>();
  for (const [direction, directionPatterns] of grouped) {
    const orderedPatterns = [...directionPatterns].sort((left, right) => orderedStops(right).length - orderedStops(left).length || left.id.localeCompare(right.id));
    const first = orderedPatterns[0];
    if (first === undefined) continue;

    const stations = [...orderedStops(first)];
    const knownStationIds = new Set(stations.map((stop) => stop.station.id));
    for (const pattern of orderedPatterns.slice(1)) {
      const stops = orderedStops(pattern);
      for (let index = 0; index < stops.length; index += 1) {
        const stop = stops[index]!;
        if (knownStationIds.has(stop.station.id)) continue;

        const previousKnown = [...stops].slice(0, index).reverse().find((candidate) => knownStationIds.has(candidate.station.id));
        const nextKnown = stops.slice(index + 1).find((candidate) => knownStationIds.has(candidate.station.id));
        const previousIndex = previousKnown === undefined ? -1 : stations.findIndex((candidate) => candidate.station.id === previousKnown.station.id);
        const nextIndex = nextKnown === undefined ? stations.length : stations.findIndex((candidate) => candidate.station.id === nextKnown.station.id);
        const insertionIndex = nextIndex > previousIndex ? nextIndex : previousIndex + 1;

        stations.splice(insertionIndex, 0, stop);
        knownStationIds.add(stop.station.id);
      }
    }
    canonical.set(direction, stations);
  }
  return canonical;
}

export function layoutSchematicPatterns(patterns: readonly SchematicPattern[]): readonly PlottedPattern[] {
  const directionRows = new Map<DirectionId, number>();
  for (const pattern of patterns) {
    if (!directionRows.has(pattern.direction.id)) directionRows.set(pattern.direction.id, directionRows.size);
  }
  const canonicalStops = canonicalStopsByDirection(patterns);
  return patterns.map((pattern, patternIndex) => {
    const rowIndex = directionRows.get(pattern.direction.id) ?? patternIndex;
    const axis = canonicalStops.get(pattern.direction.id) ?? orderedStops(pattern);
    const xByStation = new Map(axis.map((stop, stopIndex) => [stop.station.id, ORIGIN_X + stopIndex * STOP_SPACING]));
    const stops = orderedStops(pattern).map((stop) => ({
        ...stop,
        x: xByStation.get(stop.station.id) ?? ORIGIN_X,
        y: ORIGIN_Y + rowIndex * PATTERN_SPACING,
      }));
    const axisStops = axis.map((stop) => ({
      ...stop,
      x: xByStation.get(stop.station.id) ?? ORIGIN_X,
      y: ORIGIN_Y + rowIndex * PATTERN_SPACING,
    }));
    return {
      pattern,
      stops,
      axisStops,
      stopByStation: new Map(stops.map((stop) => [stop.station.id, stop])),
      destinationLabelY: (stops[0]?.y ?? ORIGIN_Y) - DESTINATION_LABEL_OFFSET_Y,
    };
  });
}

export function schematicWidth(patterns: readonly PlottedPattern[]): number {
  const furthest = Math.max(0, ...patterns.flatMap((pattern) => pattern.axisStops.map((stop) => stop.x)));
  return Math.max(620, furthest + 78);
}

export function schematicHeight(patterns: readonly PlottedPattern[]): number {
  if (patterns.length === 0) return 170;
  const rowCount = new Set(patterns.map(({ pattern }) => pattern.direction.id)).size;
  return Math.max(170, ORIGIN_Y + (rowCount - 1) * PATTERN_SPACING + 72);
}

function patternForTrain(train: TrainDetail, patterns: readonly PlottedPattern[], directionHint: DirectionId | null): PlottedPattern | undefined {
  if (train.patternId !== null) {
    const exact = patterns.find((candidate) => candidate.pattern.id === train.patternId);
    if (exact !== undefined) return exact;
  }
  const stationId = train.position.kind === "at_station"
    ? train.position.stationId
    : train.position.kind === "unknown"
      ? train.position.stationHintId
      : null;
  if (stationId === null) return undefined;
  const direction = train.direction?.id ?? directionHint;
  if (direction !== null) {
    const directional = patterns.find((candidate) => candidate.pattern.direction.id === direction && candidate.stopByStation.has(stationId));
    if (directional !== undefined) return directional;
  }
  return patterns.find((candidate) => candidate.stopByStation.has(stationId));
}

export function pointForTrain(train: TrainDetail, patterns: readonly PlottedPattern[], directionHint: DirectionId | null = null): TrainPoint | null {
  const pattern = patternForTrain(train, patterns, directionHint);
  if (pattern === undefined) return null;
  if (train.position.kind === "unknown") {
    if (train.position.stationHintId === null) return null;
    const stop = pattern.stopByStation.get(train.position.stationHintId);
    return stop === undefined ? null : { x: stop.x, y: stop.y, patternId: pattern.pattern.id };
  }
  if (train.position.kind === "at_station") {
    const stop = pattern.stopByStation.get(train.position.stationId);
    return stop === undefined ? null : { x: stop.x, y: stop.y, patternId: pattern.pattern.id };
  }
  const from = pattern.stopByStation.get(train.position.fromStationId);
  const to = pattern.stopByStation.get(train.position.toStationId);
  if (from === undefined || to === undefined) return null;
  const progress = train.position.progress ?? 0.5;
  return {
    x: from.x + (to.x - from.x) * progress,
    y: from.y + (to.y - from.y) * progress,
    patternId: pattern.pattern.id,
  };
}
