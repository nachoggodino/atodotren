import { describe, expect, it } from "vitest";
import { createFixtureAdapter } from "@/lib/fixtures/scenarios";
import { layoutSchematicRows, pointForTrain, schematicHeight } from "@/lib/domain/schematic";

describe("schematic geometry", () => {
  it("positions forward and reverse trains from their own ordered patterns when progress is known", async () => {
    const line = await createFixtureAdapter("reverse-branch").liveLine("c1");
    expect(line).not.toBeNull();
    const plotted = layoutSchematicRows(line!.patterns).flatMap((row) => row.patterns);
    const reverse = line!.trains.find((train) => train.direction?.id === 1 && train.position.kind === "between_stations");
    expect(reverse).toBeDefined();
    if (reverse?.position.kind !== "between_stations") throw new Error("Expected reverse between-stations fixture");
    const point = pointForTrain({ ...reverse, position: { ...reverse.position, progress: 0.5 } }, plotted);
    expect(point?.patternId).toBe(reverse.patternId);
    expect(point?.x).toBeTypeOf("number");
  });

  it("uses known station and journey direction hints without fabricating coordinates", async () => {
    const line = await createFixtureAdapter("reverse-branch").liveLine("c1");
    const plotted = layoutSchematicRows(line!.patterns).flatMap((row) => row.patterns);
    const unknown = line!.trains.find((train) => train.position.kind === "unknown");
    expect(unknown).toBeDefined();
    expect(pointForTrain(unknown!, plotted)).not.toBeNull();
    expect(pointForTrain(unknown!, plotted, 1)?.patternId).toBe("c1-main-1");
    if (unknown?.position.kind !== "unknown") throw new Error("Expected unknown-position fixture");
    expect(pointForTrain({ ...unknown, patternId: null, position: { ...unknown.position, stationHintId: null } }, plotted)).toBeNull();

    const atStation = line!.trains.find((train) => train.position.kind === "at_station");
    expect(atStation).toBeDefined();
    expect(pointForTrain({ ...atStation!, patternId: null }, plotted)).not.toBeNull();

    const between = line!.trains.find((train) => train.position.kind === "between_stations");
    expect(between).toBeDefined();
    if (between?.position.kind !== "between_stations") throw new Error("Expected between-stations fixture");
    const midpoint = pointForTrain({ ...between, position: { ...between.position, progress: null } }, plotted);
    expect(midpoint).not.toBeNull();
    const plottedPattern = plotted.find((candidate) => candidate.pattern.id === midpoint?.patternId);
    const from = plottedPattern?.stopByStation.get(between.position.fromStationId);
    const to = plottedPattern?.stopByStation.get(between.position.toStationId);
    expect(midpoint?.x).toBe(((from?.x ?? 0) + (to?.x ?? 0)) / 2);
    expect(midpoint?.y).toBe(((from?.y ?? 0) + (to?.y ?? 0)) / 2);
  });

  it("renders two direction groups, sharing junctions but only drawing real branch edges", async () => {
    const line = await createFixtureAdapter("reverse-branch").liveLine("c1");
    const rows = layoutSchematicRows(line!.patterns);
    expect(rows.map((row) => row.direction)).toEqual([0, 1]);
    const forward = rows[0]!;
    const expectedEdges = new Set(forward.patterns.flatMap(({ pattern }) =>
      pattern.stops.slice(1).map((stop, index) => `${pattern.stops[index]!.station.id}:${stop.station.id}`)));
    expect(new Set(forward.edges.map(({ from, to }) => `${from.station.id}:${to.station.id}`))).toEqual(expectedEdges);
    expect(forward.stops.filter((stop) => stop.station.id === "chamartin")).toHaveLength(1);
    expect(forward.patterns[1]!.stops.at(-1)!.y).not.toBe(forward.patterns[0]!.stops.at(-1)!.y);
    expect(schematicHeight(rows)).toBeGreaterThan(schematicHeight(rows.slice(0, 1)));
  });

  it("rejoins at a shared downstream station without a false connection", async () => {
    const line = await createFixtureAdapter("reverse-branch").liveLine("c1");
    const main = line!.patterns.find((pattern) => pattern.id === "c1-main-0")!;
    const alternative = line!.patterns.find((pattern) => pattern.id === "c1-airport-0")!;
    const branch = { ...alternative, stops: [main.stops[0]!, alternative.stops[3]!, main.stops[3]!].map((stop, order) => ({ ...stop, order })) };
    const [row] = layoutSchematicRows([main, branch]);
    const [trunk, fork] = row!.patterns;
    expect(fork!.stops[0]!.nodeId).toBe(trunk!.stops[0]!.nodeId);
    expect(fork!.stops.at(-1)!.nodeId).toBe(trunk!.stops[3]!.nodeId);
    expect(fork!.stops[1]!.y).not.toBe(trunk!.stops[1]!.y);
    expect(fork!.edges).toHaveLength(2);
  });

  it("shares the established track for non-stop services instead of adding fictitious branches", async () => {
    const line = await createFixtureAdapter("reverse-branch").liveLine("c1");
    const main = line!.patterns.find((pattern) => pattern.id === "c1-main-0")!;
    const express = { ...main, id: "express", stops: [main.stops[0]!, main.stops[3]!] };
    const [row] = layoutSchematicRows([main, express]);
    expect(row!.edges).toHaveLength(main.stops.length - 1);
    expect(row!.patterns[1]!.edges[0]!.points.every((point) => point.y === row!.stops[0]!.y)).toBe(true);
    expect(row!.bottom).toBe(row!.stops[0]!.y);
  });

  it("places reversed partial GTFS patterns in the matching physical direction", async () => {
    const line = await createFixtureAdapter("reverse-branch").liveLine("c1");
    const forward = line!.patterns.find((pattern) => pattern.id === "c1-main-0")!;
    const reverse = line!.patterns.find((pattern) => pattern.id === "c1-main-1")!;
    const partial = { ...forward, id: "reverse-labelled-forward", stops: reverse.stops.slice(1, 4) };
    const rows = layoutSchematicRows([forward, reverse, partial]);
    expect(rows[0]!.patterns.map(({ pattern }) => pattern.id)).toEqual([forward.id]);
    expect(rows[1]!.patterns.map(({ pattern }) => pattern.id)).toContain(partial.id);
    expect(rows[1]!.stops).toHaveLength(reverse.stops.length);
  });

  it("extends a partial trunk without allocating an additional lane", async () => {
    const line = await createFixtureAdapter("reverse-branch").liveLine("c1");
    const main = line!.patterns.find((pattern) => pattern.id === "c1-main-0")!;
    const first = { ...main, id: "first", stops: main.stops.slice(0, -1) };
    const tail = { ...main, id: "tail", stops: main.stops.slice(-3) };
    const [row] = layoutSchematicRows([first, tail]);
    expect(row!.stops).toHaveLength(main.stops.length);
    expect(new Set(row!.stops.map((stop) => stop.y)).size).toBe(1);
  });

  it("shares a row and coordinates for a short-turn contiguous pattern", async () => {
    const line = await createFixtureAdapter("reverse-branch").liveLine("c1");
    const main = line!.patterns.find((pattern) => pattern.id === "c1-main-0")!;
    const short = { ...main, id: "short", stops: main.stops.slice(1, 4), destination: main.stops[3]!.station };
    const rows = layoutSchematicRows([short, main]);
    expect(rows).toHaveLength(1);
    const [full, partial] = rows[0]!.patterns;
    expect(partial!.stops.map(({ x, y }) => [x, y])).toEqual(full!.stops.slice(1, 4).map(({ x, y }) => [x, y]));
  });
});
