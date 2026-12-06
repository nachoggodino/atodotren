import type { DirectionDescriptor, SchematicPattern } from "@/lib/domain/contracts";
import { MADRID_NETWORK } from "@/lib/domain/network";
import type { PostgresClient } from "./client";
import { cacheKey, createCache } from "../cache";
import { STATIC_CATALOG_TTL_SECONDS, type StaticVersion } from "./static-version";
import { topologyFromRows } from "./mappers/catalog";
import { parseTopologyRow } from "./row-parser";

export interface TopologyRepository {
  patterns(lineSlug: string, feedVersions?: readonly string[]): Promise<readonly SchematicPattern[]>;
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
    async directions(lineSlug) {
      const topology = await patterns(lineSlug);
      const byDirection = new Map<number, DirectionDescriptor>();
      for (const pattern of topology) if (!byDirection.has(pattern.direction.id)) byDirection.set(pattern.direction.id, pattern.direction);
      return [...byDirection.values()].sort((left, right) => left.id - right.id);
    },
  };
}
