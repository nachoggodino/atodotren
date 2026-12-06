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
const GROUP_GAP = 108;
const ORIGIN_X = 58;
const ORIGIN_Y = 52;
const DESTINATION_LABEL_OFFSET_Y = 24;

interface Node {
  readonly id: number;
  readonly stop: SchematicStop;
  readonly lane: number;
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
  const byStation = new Map<string, Node>();
  const paths: { pattern: SchematicPattern; stops: readonly SchematicStop[]; nodes: Node[] }[] = [];
  let nextLane = 0;
  // Share real junctions when they form a directed acyclic graph. A loop or
  // contradictory order needs a separate occurrence, never an invented edge.
  for (const { pattern, stops } of routes) {
    const lane = nextLane;
    const created: Node[] = [];
    const local = new Set<string>();
    const path = stops.map((stop) => {
      const existing = local.has(stop.station.id) ? undefined : byStation.get(stop.station.id);
      local.add(stop.station.id);
      if (existing !== undefined) return existing;
      const node: Node = { id: nodes.length + created.length, stop, lane, next: new Set(), rank: 0 };
      created.push(node);
      return node;
    });
    const added: [Node, Node][] = [];
    let conflict = false;
    for (let index = 1; index < path.length; index += 1) {
      const from = path[index - 1]!, to = path[index]!;
      if (from.next.has(to)) continue;
      if (reaches(to, from)) { conflict = true; break; }
      from.next.add(to);
      added.push([from, to]);
    }
    if (conflict) {
      for (const [from, to] of added) from.next.delete(to);
      created.length = 0;
      path.splice(0, path.length, ...stops.map((stop, index): Node => ({
        id: nodes.length + index, stop, lane, next: new Set(), rank: 0,
      })));
      for (let index = 1; index < path.length; index += 1) path[index - 1]!.next.add(path[index]!);
      created.push(...path);
    }
    if (created.length > 0) nextLane += 1;
    for (const node of created) {
      nodes.push(node);
      if (!byStation.has(node.stop.station.id)) byStation.set(node.stop.station.id, node);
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
  const plotted = new Map(nodes.map((node): [Node, PlottedStop] => [node, {
    ...node.stop, nodeId: node.id, x: ORIGIN_X + node.rank * STOP_SPACING, y: originY + node.lane * BRANCH_SPACING,
  }]));
  const stops = [...plotted.values()];
  const edges = new Map<string, PlottedEdge>();
  let bottom = Math.max(originY, ...stops.map((stop) => stop.y));
  for (const node of nodes) for (const next of node.next) {
    const from = plotted.get(node)!, to = plotted.get(next)!;
    const middle = (from.x + to.x) / 2;
    let points: readonly Point[] = from.y === to.y ? [from, to] : [
      from, { x: middle - 12, y: from.y }, { x: middle + 12, y: to.y }, to,
    ];
    // Express paths must bypass intermediate stations they do not serve.
    if (from.y === to.y && stops.some((stop) => stop.y === from.y && stop.x > from.x && stop.x < to.x)) {
      bottom += BRANCH_SPACING;
      points = [from, { x: from.x + 26, y: bottom }, { x: to.x - 26, y: bottom }, to];
    }
    edges.set(`${node.id}:${next.id}`, { from, to, points });
  }
  const plottedPatterns = paths.map(({ pattern, stops: routeStops, nodes: path }) => {
    const patternStops = path.map((node, index) => ({ ...plotted.get(node)!, order: routeStops[index]!.order }));
    return {
      pattern, stops: patternStops,
      edges: path.slice(1).map((node, index) => edges.get(`${path[index]!.id}:${node.id}`)!),
      stopByStation: new Map(patternStops.map((stop) => [stop.station.id, stop])),
    };
  });
  return { direction, stops, edges: [...edges.values()], patterns: plottedPatterns, destinationLabelY: originY - DESTINATION_LABEL_OFFSET_Y, bottom };
}

export function layoutSchematicRows(patterns: readonly SchematicPattern[]): readonly PlottedRow[] {
  const rows: PlottedRow[] = [];
  let originY = ORIGIN_Y;
  for (const direction of [0, 1] as const) {
    const group = patterns.filter((pattern) => pattern.direction.id === direction && pattern.stops.length > 0);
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
