import type { LineRef, SearchResult, StationRef } from "@/lib/domain/contracts";
import { DataContractError } from "@/lib/domain/errors";
import { MADRID_NETWORK } from "@/lib/domain/network";
import { SEARCH_RESULT_LIMIT } from "@/lib/domain/search";
import type { PostgresClient } from "./client";
import { createCache, cacheKey } from "../cache";
import { STATIC_CATALOG_TTL_SECONDS, type StaticVersion } from "./static-version";
import { stationDisplayName } from "@/lib/domain/station-names";
import { lineFromCatalogRow, stationFromCatalogRow } from "./mappers/catalog";
import { parseLineCatalogRow, parseSearchRow, parseStationCatalogRow } from "./row-parser";

export interface CatalogRepository {
  lines(): Promise<readonly LineRef[]>;
  stations(): Promise<readonly StationRef[]>;
  line(slug: string): Promise<LineRef | null>;
  station(slug: string): Promise<StationRef | null>;
  search(query: string): Promise<readonly SearchResult[]>;
}

export function createCatalogRepository(client: PostgresClient, version: StaticVersion): CatalogRepository {
  const cached = createCache();
  async function lines(): Promise<readonly LineRef[]> {
    const versions = await version();
    return cached(cacheKey(["lines", versions]), STATIC_CATALOG_TTL_SECONDS, async () => {
      const rows = await client.query(
        "SELECT * FROM api.line_catalog WHERE network_slug = $1 ORDER BY display_order, length(substring(public_code from '[0-9]+')), public_code",
        [MADRID_NETWORK.slug],
      );
      return rows.map(parseLineCatalogRow).map(lineFromCatalogRow);
    });
  }

  return {
    lines,
    async stations() {
      const rows = await client.query(
        "SELECT * FROM api.station_catalog WHERE network_slug = $1 ORDER BY slug_es",
        [MADRID_NETWORK.slug],
      );
      return rows.map((row) => stationFromCatalogRow(parseStationCatalogRow(row)));
    },
    async line(slug) {
      const matches = (await lines()).filter((line) => line.slug === slug);
      if (matches.length > 1) throw new DataContractError("api.line_catalog", `duplicate line slug ${slug}`);
      return matches[0] ?? null;
    },
    async station(slug) {
      const rows = await client.query(
        "SELECT * FROM api.station_catalog WHERE network_slug = $1 AND (slug_es = $2 OR slug_en = $2 OR public_id = $2)",
        [MADRID_NETWORK.slug, slug],
      );
      if (rows.length > 1) throw new DataContractError("api.station_catalog", `ambiguous station key ${slug}`);
      return rows[0] === undefined ? null : stationFromCatalogRow(parseStationCatalogRow(rows[0]));
    },
    async search(searchTerm) {
      const rows = await client.query("SELECT * FROM api.catalog_search($1, $2)", [searchTerm, SEARCH_RESULT_LIMIT]);
      return rows.map(parseSearchRow).map<SearchResult>((row) => ({
        kind: row.kind,
        id: row.id,
        slug: { es: row.slugEs, en: row.slugEn },
        code: row.code,
        name: row.kind === "station" ? { es: stationDisplayName(row.nameEs), en: stationDisplayName(row.nameEn) } : { es: row.nameEs, en: row.nameEn },
      }));
    },
  };
}
