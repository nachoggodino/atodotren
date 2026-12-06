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

  it("keeps divergent branches on separate rows with their actual destinations", async () => {
    const line = await createFixtureAdapter("reverse-branch").liveLine("c1");
    const rows = layoutSchematicRows(line!.patterns);
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row.stops.map((stop) => stop.station.id)).toEqual(row.patterns[0]!.pattern.stops.map((stop) => stop.station.id));
    }
    expect(new Set(rows.map((row) => row.stops[0]!.y)).size).toBe(3);
    expect(schematicHeight(rows)).toBeGreaterThan(schematicHeight(rows.slice(0, 2)));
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
