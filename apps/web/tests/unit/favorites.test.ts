import { describe, expect, it } from "vitest";
import { parseFavorites, toggleFavorite, type Favorite } from "@/lib/domain/favorites";
import { entityRoute } from "@/lib/domain/entity-route";

const line: Favorite = { kind: "line", id: "line-c1", slug: { es: "c1", en: "c1" }, label: "C1" };
const station: Favorite = { kind: "station", id: "18000", slug: { es: "aeropuerto", en: "airport" }, label: "Aeropuerto" };

describe("favorites", () => {
  it("adds and removes by entity identity, not display label or language", () => {
    const items = toggleFavorite(toggleFavorite([], line), station);
    expect(items).toEqual([line, station]);
    expect(toggleFavorite(items, { ...station, label: "Airport" })).toEqual([line]);
  });
  it("ignores invalid storage and deduplicates valid entities", () => {
    expect(parseFavorites("invalid")).toEqual([]);
    expect(parseFavorites("{}")).toEqual([]);
    expect(parseFavorites(JSON.stringify([line, null, line, station, { ...station, slug: { es: "../bad", en: "bad" } }]))).toEqual([line, station]);
  });
  it("builds both destinations in the active language", () => {
    expect(entityRoute(station, "en", "live")).toBe("/en/live/station/airport");
    expect(entityRoute(station, "es", "explore")).toBe("/es/explore/station/aeropuerto");
    expect(entityRoute(line, "en", "explore")).toBe("/en/explore/line/c1");
  });
});
