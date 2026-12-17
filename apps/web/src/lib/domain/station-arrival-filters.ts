import type { StationArrivalFilters } from "./contracts";
import { ValidationError } from "./errors";

export const EMPTY_STATION_ARRIVAL_FILTERS: StationArrivalFilters = { lineSlugs: [], followingStationId: null };

export function hasStationArrivalFilters(filters: StationArrivalFilters): boolean {
  return filters.lineSlugs.length > 0 || filters.followingStationId !== null;
}

export function parseStationArrivalFilters(params: Pick<URLSearchParams, "getAll">): StationArrivalFilters {
  const lines = params.getAll("lines");
  const stops = params.getAll("stop");
  const validId = /^[a-z0-9-]{1,80}$/;
  const lineSlugs = lines.length === 0 || lines[0] === "" ? [] : lines[0]!.split(",");
  if (lines.length > 1 || stops.length > 1 || lineSlugs.length > 20 || lineSlugs.some((slug) => !validId.test(slug)) ||
    (stops[0] !== undefined && stops[0] !== "" && !validId.test(stops[0]))) {
    throw new ValidationError("Invalid station arrival filters", "invalid-station-arrival-filters");
  }
  return { lineSlugs: [...new Set(lineSlugs)].sort(), followingStationId: stops[0] || null };
}

export function writeStationArrivalFilters(params: URLSearchParams, filters: StationArrivalFilters): void {
  if (filters.lineSlugs.length === 0) params.delete("lines");
  else params.set("lines", [...new Set(filters.lineSlugs)].sort().join(","));
  if (filters.followingStationId === null) params.delete("stop");
  else params.set("stop", filters.followingStationId);
}
