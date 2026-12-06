import type { DirectionId, SchematicPattern, SchematicStop, TrainDetail } from "./contracts";
import { mergeStationSequences, orderedStops } from "./station-order";

export interface PlottedStop extends SchematicStop {
  readonly x: number;
  readonly y: number;
}

export interface PlottedPattern {
  readonly pattern: SchematicPattern;
  readonly stops: readonly PlottedStop[];
  readonly stopByStation: ReadonlyMap<string, PlottedStop>;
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

export function canonicalStopsByDirection(patterns: readonly SchematicPattern[]): ReadonlyMap<DirectionId, readonly SchematicStop[]> {
  const grouped = new Map<DirectionId, SchematicPattern[]>();
  for (const pattern of patterns) {
    const group = grouped.get(pattern.direction.id) ?? [];
    group.push(pattern);
    grouped.set(pattern.direction.id, group);
  }
  return new Map([...grouped].map(([direction, group]) => [direction, mergeStationSequences(
    group.sort((left, right) => right.stops.length - left.stops.length || left.id.localeCompare(right.id))
      .map((pattern) => orderedStops(pattern).map((stop) => stop.station)),
  ).map((station, order) => ({ station, order }))]));
}

export interface PlottedRow {
  readonly stops: readonly PlottedStop[];
  readonly patterns: readonly PlottedPattern[];
  readonly destinationLabelY: number;
}

// A shorter pattern can share a track only if it is a contiguous part of
// the representative. Diverging branches keep separate tracks and labels.
export function layoutSchematicRows(patterns: readonly SchematicPattern[]): readonly PlottedRow[] {
  const ordered = patterns.map((pattern) => ({ pattern, stops: orderedStops(pattern) }))
    .sort((left, right) => left.pattern.direction.id - right.pattern.direction.id
      || right.stops.length - left.stops.length || left.pattern.id.localeCompare(right.pattern.id));
  const rows: { stops: readonly PlottedStop[]; patterns: PlottedPattern[]; destinationLabelY: number }[] = [];
  for (const { pattern, stops } of ordered) {
    if (stops.length === 0) continue;
    let offset = -1;
    const row = rows.find((candidate) => {
      if (candidate.patterns[0]?.pattern.direction.id !== pattern.direction.id) return false;
      offset = candidate.stops.findIndex((_, start) => stops.every((stop, index) => candidate.stops[start + index]?.station.id === stop.station.id));
      return offset >= 0;
    });
    const target = row ?? {
      stops: stops.map((stop, index) => ({ ...stop, x: ORIGIN_X + index * STOP_SPACING, y: ORIGIN_Y + rows.length * PATTERN_SPACING })),
      patterns: [],
      destinationLabelY: ORIGIN_Y + rows.length * PATTERN_SPACING - DESTINATION_LABEL_OFFSET_Y,
    };
    if (row === undefined) {
      rows.push(target);
      offset = 0;
    }
    const plotted = target.stops.slice(offset, offset + stops.length);
    target.patterns.push({ pattern, stops: plotted, stopByStation: new Map(plotted.map((stop) => [stop.station.id, stop])) });
  }
  return rows;
}

export function schematicWidth(rows: readonly PlottedRow[]): number {
  const furthest = Math.max(0, ...rows.flatMap((row) => row.stops.map((stop) => stop.x)));
  return Math.max(620, furthest + 78);
}

export function schematicHeight(rows: readonly PlottedRow[]): number {
  return Math.max(170, ORIGIN_Y + (rows.length - 1) * PATTERN_SPACING + 72);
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
