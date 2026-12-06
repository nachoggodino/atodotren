import type { DirectionId, SchematicPattern, SchematicStop, TrainDetail } from "./contracts";
import { orderedStops } from "./station-order";

interface Point { readonly x: number; readonly y: number }
export interface PlottedStop extends SchematicStop, Point { readonly nodeId: number }
export interface PlottedEdge { readonly from: PlottedStop; readonly to: PlottedStop; readonly points: readonly Point[] }
export interface PlottedPattern {
  readonly pattern: SchematicPattern;
  readonly stops: readonly PlottedStop[];
  readonly edges: readonly PlottedEdge[];
  readonly stopByStation: ReadonlyMap<string, PlottedStop>;
}
export interface PlottedRow {
  readonly direction: DirectionId;
  readonly stops: readonly PlottedStop[];
  readonly edges: readonly PlottedEdge[];
  readonly patterns: readonly PlottedPattern[];
  readonly destinationLabelY: number;
  readonly bottom: number;
}
export interface TrainPoint extends Point { readonly patternId: string }

const STOP_SPACING = 88;
const BRANCH_SPACING = 64;
const GROUP_GAP = 90;
const ORIGIN_X = 58;
const ORIGIN_Y = 52;
const DESTINATION_LABEL_OFFSET_Y = 24;

interface Node {
  readonly id: number;
  readonly stop: SchematicStop;
  lane: number;
  readonly next: Set<Node>;
  rank: number;
}

function reaches(node: Node, target: Node, seen = new Set<Node>()): boolean {
  if (node === target) return true;
  if (seen.has(node)) return false;
  seen.add(node);
  return [...node.next].some((next) => reaches(next, target, seen));
}

function layoutDirection(direction: DirectionId, patterns: readonly SchematicPattern[], originY: number): PlottedRow {
  const routes = patterns.map((pattern) => ({ pattern, stops: orderedStops(pattern) }))
    .filter(({ stops }) => stops.length > 0)
    .sort((left, right) => right.stops.length - left.stops.length || left.pattern.id.localeCompare(right.pattern.id));
  const nodes: Node[] = [];
  const byStation = new Map<string, Node[]>();
  const paths: { pattern: SchematicPattern; stops: readonly SchematicStop[]; nodes: Node[] }[] = [];
  // Share each station wherever doing so preserves the directed order.
  // For a genuine reversal or loop, duplicate only the conflicting station
  // occurrence, not the whole route.
  for (const { pattern, stops } of routes) {
    const path: Node[] = [];
    for (const stop of stops) {
      const previous = path.at(-1);
      const occurrences = byStation.get(stop.station.id) ?? [];
      let node = occurrences.find((candidate) =>
        !path.includes(candidate) && (previous === undefined || !reaches(candidate, previous)));
      if (node === undefined) {
        node = { id: nodes.length, stop, lane: -1, next: new Set(), rank: 0 };
        nodes.push(node);
        occurrences.push(node);
        byStation.set(stop.station.id, occurrences);
      }
      previous?.next.add(node);
      path.push(node);
    }
    paths.push({ pattern, stops, nodes: path });
  }

  // Longest-path ranks preserve every route's order and align shared nodes.
  const indegree = new Map(nodes.map((node) => [node, 0]));
  for (const node of nodes) for (const next of node.next) indegree.set(next, indegree.get(next)! + 1);
  const queue = nodes.filter((node) => indegree.get(node) === 0);
  for (let index = 0; index < queue.length; index += 1) {
    const node = queue[index]!;
    for (const next of node.next) {
      next.rank = Math.max(next.rank, node.rank + 1);
      const remaining = indegree.get(next)! - 1;
      indegree.set(next, remaining);
      if (remaining === 0) queue.push(next);
    }
  }
  // Assign lanes to contiguous new segments, not whole patterns. Extend
  // an existing trunk when its ranks are free, and reuse branch lanes for
  // non-overlapping intervals. This keeps short turns and extensions compact.
  const occupied: { start: number; end: number }[][] = [];
  function allocate(start: number, end: number, preferred: readonly number[]): number {
    const choices = [...new Set([...preferred, ...occupied.keys()])].filter((lane) => lane >= 0);
    const lane = choices.find((candidate) => !(occupied[candidate] ?? []).some((range) =>
      start <= range.end && end >= range.start)) ?? occupied.length;
    (occupied[lane] ??= []).push({ start, end });
    return lane;
  }
  for (const { nodes: path } of paths) {
    for (let index = 0; index < path.length;) {
      if (path[index]!.lane >= 0) { index += 1; continue; }
      const start = index;
      while (index < path.length && path[index]!.lane < 0) index += 1;
      const run = path.slice(start, index);
      const before = path[start - 1], after = path[index];
      const lane = allocate(run[0]!.rank, run.at(-1)!.rank, [before?.lane ?? -1, after?.lane ?? -1, 0]);
      for (const node of run) node.lane = lane;
    }
  }

  const plotted = new Map(nodes.map((node): [Node, PlottedStop] => [node, {
    ...node.stop, nodeId: node.id, x: ORIGIN_X + node.rank * STOP_SPACING, y: originY + node.lane * BRANCH_SPACING,
  }]));
  const stops = [...plotted.values()];
  const edges = new Map<string, PlottedEdge>();
  const bottom = Math.max(originY, ...stops.map((stop) => stop.y));
  const renderedEdges: PlottedEdge[] = [];
  // A non-stop service over an established straight track does not imply
  // a physical fork. Reuse that track for train interpolation, and draw
  // the existing consecutive edges once.
  function hasIntermediateTrack(from: Node, to: Node): boolean {
    const queue = [...from.next].filter((next) => next !== to && next.lane === from.lane);
    const visited = new Set<Node>();
    for (let index = 0; index < queue.length; index += 1) {
      const current = queue[index]!;
      if (current === to) return true;
      if (visited.has(current) || current.rank >= to.rank) continue;
      visited.add(current);
      queue.push(...[...current.next].filter((next) => next.lane === from.lane));
    }
    return false;
  }
  for (const node of nodes) for (const next of node.next) {
    const from = plotted.get(node)!, to = plotted.get(next)!;
    const middle = (from.x + to.x) / 2;
    const points: readonly Point[] = from.y === to.y ? [from, to] : [
      from, { x: middle - 12, y: from.y }, { x: middle + 12, y: to.y }, to,
    ];
    const edge = { from, to, points };
    edges.set(`${node.id}:${next.id}`, edge);
    if (node.lane !== next.lane || !hasIntermediateTrack(node, next)) renderedEdges.push(edge);
  }
  const plottedPatterns = paths.map(({ pattern, stops: routeStops, nodes: path }) => {
    const patternStops = path.map((node, index) => ({ ...plotted.get(node)!, order: routeStops[index]!.order }));
    return {
      pattern, stops: patternStops,
      edges: path.slice(1).map((node, index) => edges.get(`${path[index]!.id}:${node.id}`)!),
      stopByStation: new Map(patternStops.map((stop) => [stop.station.id, stop])),
    };
  });
  return { direction, stops, edges: renderedEdges, patterns: plottedPatterns, destinationLabelY: originY - DESTINATION_LABEL_OFFSET_Y, bottom };
}

// GTFS direction_id is a route-local label, not a physical bearing. A
// partial route that is strictly reversed against its own direction's
// longest pattern and agrees with the opposite trunk belongs to that
// visual group. Leave ambiguous and genuine diverging routes untouched.
function relativeOrder(pattern: SchematicPattern, trunk: SchematicPattern): number {
  const ranks = new Map(orderedStops(trunk).map((stop, index) => [stop.station.id, index]));
  const shared = orderedStops(pattern).flatMap((stop) => {
    const rank = ranks.get(stop.station.id);
    return rank === undefined ? [] : [rank];
  });
  if (shared.length < 2) return 0;
  if (shared.slice(1).every((rank, index) => rank > shared[index]!)) return 1;
  if (shared.slice(1).every((rank, index) => rank < shared[index]!)) return -1;
  return 0;
}

export function layoutSchematicRows(patterns: readonly SchematicPattern[]): readonly PlottedRow[] {
  const groups = ([0, 1] as const).map((direction) => patterns.filter((pattern) =>
    pattern.direction.id === direction && pattern.stops.length > 0)
    .sort((left, right) => right.stops.length - left.stops.length || left.id.localeCompare(right.id)));
  const trunks = groups.map((group) => group[0]);
  const visualGroups: SchematicPattern[][] = [[], []];
  for (const [direction, group] of groups.entries()) {
    for (const pattern of group) {
      const own = trunks[direction], opposite = trunks[1 - direction];
      const reversed = own !== undefined && opposite !== undefined && pattern !== own
        && relativeOrder(pattern, own) === -1 && relativeOrder(pattern, opposite) === 1;
      visualGroups[reversed ? 1 - direction : direction]!.push(pattern);
    }
  }
  const rows: PlottedRow[] = [];
  let originY = ORIGIN_Y;
  for (const direction of [0, 1] as const) {
    const group = visualGroups[direction]!;
    if (group.length === 0) continue;
    const row = layoutDirection(direction, group, originY);
    rows.push(row);
    originY = row.bottom + GROUP_GAP;
  }
  return rows;
}

export function schematicWidth(rows: readonly PlottedRow[]): number {
  return Math.max(620, Math.max(0, ...rows.flatMap((row) => row.stops.map((stop) => stop.x))) + 78);
}

export function schematicHeight(rows: readonly PlottedRow[]): number {
  return Math.max(170, (rows.at(-1)?.bottom ?? ORIGIN_Y) + 72);
}

function patternForTrain(train: TrainDetail, patterns: readonly PlottedPattern[], directionHint: DirectionId | null): PlottedPattern | undefined {
  const position = train.position;
  const contains = (candidate: PlottedPattern) => {
    if (position.kind === "between_stations") {
      const from = candidate.stops.findIndex((stop) => stop.station.id === position.fromStationId);
      return from >= 0 && candidate.stops.some((stop, index) => index > from && stop.station.id === position.toStationId);
    }
    const stationId = position.kind === "at_station" ? position.stationId : position.stationHintId;
    return stationId !== null && candidate.stopByStation.has(stationId);
  };
  if (train.patternId !== null) {
    const exact = patterns.find((candidate) => candidate.pattern.id === train.patternId);
    if (exact !== undefined) return contains(exact) ? exact : undefined;
  }
  const direction = train.direction?.id ?? directionHint;
  return patterns.find((candidate) => (direction === null || candidate.pattern.direction.id === direction) && contains(candidate));
}

function interpolatePath(points: readonly Point[], progress: number): Point {
  const lengths = points.slice(1).map((point, index) => Math.hypot(point.x - points[index]!.x, point.y - points[index]!.y));
  let remaining = Math.max(0, Math.min(1, progress)) * lengths.reduce((sum, length) => sum + length, 0);
  for (const [index, length] of lengths.entries()) {
    if (remaining <= length && length > 0) {
      const from = points[index]!, to = points[index + 1]!, fraction = remaining / length;
      return { x: from.x + (to.x - from.x) * fraction, y: from.y + (to.y - from.y) * fraction };
    }
    remaining -= length;
  }
  return points.at(-1)!;
}

export function pointForTrain(train: TrainDetail, patterns: readonly PlottedPattern[], directionHint: DirectionId | null = null): TrainPoint | null {
  const pattern = patternForTrain(train, patterns, directionHint);
  if (pattern === undefined) return null;
  const position = train.position;
  if (position.kind === "between_stations") {
    const from = pattern.stops.findIndex((stop) => stop.station.id === position.fromStationId);
    const to = pattern.stops.findIndex((stop, index) => index > from && stop.station.id === position.toStationId);
    if (from < 0 || to < 0) return null;
    const points = pattern.edges.slice(from, to).flatMap((edge, index) => index === 0 ? edge.points : edge.points.slice(1));
    return { ...interpolatePath(points, position.progress ?? 0.5), patternId: pattern.pattern.id };
  }
  const stationId = position.kind === "at_station" ? position.stationId : position.stationHintId;
  const stop = stationId === null ? undefined : pattern.stopByStation.get(stationId);
  return stop === undefined ? null : { x: stop.x, y: stop.y, patternId: pattern.pattern.id };
}
