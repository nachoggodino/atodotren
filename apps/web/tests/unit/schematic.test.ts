import { describe, expect, it } from "vitest";
import { createFixtureAdapter } from "@/lib/fixtures/scenarios";
import { layoutSchematicPatterns, pointForTrain, schematicHeight } from "@/lib/domain/schematic";

describe("schematic geometry", () => {
  it("positions forward and reverse trains from their own ordered patterns when progress is known", async () => {
    const line = await createFixtureAdapter("reverse-branch").liveLine("c1");
    expect(line).not.toBeNull();
    const plotted = layoutSchematicPatterns(line!.patterns);
    const reverse = line!.trains.find((train) => train.direction?.id === 1 && train.position.kind === "between_stations");
    expect(reverse).toBeDefined();
    if (reverse?.position.kind !== "between_stations") throw new Error("Expected reverse between-stations fixture");
    const point = pointForTrain({ ...reverse, position: { ...reverse.position, progress: 0.5 } }, plotted);
    expect(point?.patternId).toBe(reverse.patternId);
    expect(point?.x).toBeTypeOf("number");
  });

  it("uses known station and journey direction hints without fabricating coordinates", async () => {
    const line = await createFixtureAdapter("reverse-branch").liveLine("c1");
    const plotted = layoutSchematicPatterns(line!.patterns);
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

  it("shares one visual row per direction while keeping branch coordinates resolvable", async () => {
    const line = await createFixtureAdapter("reverse-branch").liveLine("c1");
    const plotted = layoutSchematicPatterns(line!.patterns);
    const forwardRows = plotted.filter(({ pattern }) => pattern.direction.id === 0);
    const reverseRows = plotted.filter(({ pattern }) => pattern.direction.id === 1);

    expect(new Set(forwardRows.flatMap(({ stops }) => stops.map((stop) => stop.y))).size).toBe(1);
    expect(new Set(reverseRows.flatMap(({ stops }) => stops.map((stop) => stop.y))).size).toBe(1);
    expect(schematicHeight(plotted)).toBeLessThan(260);
  });

  it("aligns shared stations by identity when a branch inserts an extra stop", async () => {
    const line = await createFixtureAdapter("reverse-branch").liveLine("c1");
    expect(line).not.toBeNull();
    const main = line!.patterns.find((pattern) => pattern.id === "c1-main-0")!;
    const branch = line!.patterns.find((pattern) => pattern.id === "c1-airport-0")!;
    const shiftedBranch = {
      ...branch,
      stops: [
        { station: branch.stops[0]!.station, order: 1 },
        { station: branch.stops[3]!.station, order: 2 },
        { station: branch.stops[1]!.station, order: 3 },
        { station: branch.stops[2]!.station, order: 4 },
      ],
    };
    const plotted = layoutSchematicPatterns([main, shiftedBranch]);
    const plottedMain = plotted.find((candidate) => candidate.pattern.id === main.id)!;
    const plottedBranch = plotted.find((candidate) => candidate.pattern.id === branch.id)!;

    expect(plottedBranch.stopByStation.get(main.stops[1]!.station.id)?.x).toBe(plottedMain.stopByStation.get(main.stops[1]!.station.id)?.x);
    expect(plottedBranch.stopByStation.get(main.stops[2]!.station.id)?.x).toBe(plottedMain.stopByStation.get(main.stops[2]!.station.id)?.x);
  });
});
