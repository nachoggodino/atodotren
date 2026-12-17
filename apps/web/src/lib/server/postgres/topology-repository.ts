import type { DirectionDescriptor, SchematicPattern, StationRef } from "@/lib/domain/contracts";
import { MADRID_NETWORK } from "@/lib/domain/network";
import type { PostgresClient } from "./client";
import { cacheKey, createCache } from "../cache";
import { STATIC_CATALOG_TTL_SECONDS, type StaticVersion } from "./static-version";
import { stationFromCatalogRow, topologyFromRows } from "./mappers/catalog";
import { parseStationCatalogRow, parseTopologyRow } from "./row-parser";

export interface TopologyRepository {
  patterns(lineSlug: string, feedVersions?: readonly string[]): Promise<readonly SchematicPattern[]>;
  stationFilterOptions(stationId: string): Promise<{ readonly lineSlugs: readonly string[]; readonly followingStations: readonly StationRef[] }>;
  directions(lineSlug: string): Promise<readonly DirectionDescriptor[]>;
}

export function createTopologyRepository(client: PostgresClient, version: StaticVersion): TopologyRepository {
  const cached = createCache();
  async function patterns(lineSlug: string, feedVersions?: readonly string[]): Promise<readonly SchematicPattern[]> {
    const versions = [...new Set(feedVersions ?? await version())].sort();
    if (versions.length === 0) return [];
    return cached(cacheKey(["patterns", MADRID_NETWORK.slug, lineSlug, versions]), STATIC_CATALOG_TTL_SECONDS, async () => {
      const rows = await client.query(
        "SELECT DISTINCT network_slug, line_slug, public_code, branch_slug, pattern_id, direction, stop_order, station_id, station_slug_es, station_slug_en, station_name_es, station_name_en FROM api.schematic_pattern_stop_versioned WHERE network_slug = $1 AND line_slug = $2 AND feed_version_id = ANY($3::bigint[]) ORDER BY pattern_id, stop_order",
        [MADRID_NETWORK.slug, lineSlug, versions],
      );
      return topologyFromRows(rows.map(parseTopologyRow));
    });
  }

  return {
    patterns,
    async stationFilterOptions(stationId) {
      const versions = [...new Set(await version())].sort();
      if (versions.length === 0) return { lineSlugs: [], followingStations: [] };
      return cached(cacheKey(["station-filter-options", MADRID_NETWORK.slug, stationId, versions]), STATIC_CATALOG_TTL_SECONDS, async () => {
        // Only the patterns serving this station, in the active/previous feed.
        // Include terminal-only lines with no later stop in that pattern.
        const rows = await client.query(
          `WITH serving AS (
             SELECT DISTINCT feed_version_id, line_slug, pattern_id, stop_order
             FROM api.schematic_pattern_stop_versioned
             WHERE network_slug = $1 AND station_id = $2 AND feed_version_id = ANY($3::bigint[])
           )
           SELECT DISTINCT serving.line_slug, onward.station_id, onward.station_slug_es,
             onward.station_slug_en, onward.station_name_es, onward.station_name_en
           FROM serving LEFT JOIN api.schematic_pattern_stop_versioned onward
             ON onward.network_slug = $1 AND onward.feed_version_id = serving.feed_version_id
             AND onward.line_slug = serving.line_slug AND onward.pattern_id = serving.pattern_id
             AND onward.stop_order > serving.stop_order`,
          [MADRID_NETWORK.slug, stationId, versions],
        );
        const lineSlugs = new Set<string>();
        const stations = new Map<string, StationRef>();
        for (const row of rows) {
          if (typeof row.line_slug !== "string") throw new Error("Invalid station topology line");
          lineSlugs.add(row.line_slug);
          if (row.station_id !== null) {
            const station = stationFromCatalogRow(parseStationCatalogRow(row, "station filter topology"));
            stations.set(station.id, station);
          }
        }
        return { lineSlugs: [...lineSlugs].sort(), followingStations: [...stations.values()] };
      });
    },
    async directions(lineSlug) {
      const topology = await patterns(lineSlug);
      const byDirection = new Map<number, DirectionDescriptor>();
      for (const pattern of topology) if (!byDirection.has(pattern.direction.id)) byDirection.set(pattern.direction.id, pattern.direction);
      return [...byDirection.values()].sort((left, right) => left.id - right.id);
    },
  };
}
