import { createCache } from "../cache";
import { LIVE_CACHE_SECONDS } from "@/lib/domain/live-policy";
import { MADRID_NETWORK } from "@/lib/domain/network";
import type { PostgresClient } from "./client";

export function createStaticVersion(client: PostgresClient) {
  const cached = createCache();
  return () => cached("active-feed", LIVE_CACHE_SECONDS, async () => {
    const rows = await client.query("SELECT feed_version_id, previous_feed_version_id FROM api.active_feed_version WHERE network_slug = $1", [MADRID_NETWORK.slug]);
    const row = rows[0];
    return row === undefined ? [] : [row.feed_version_id, row.previous_feed_version_id].flatMap((id) => id == null ? [] : [String(id)]);
  });
}

export type StaticVersion = ReturnType<typeof createStaticVersion>;
export const STATIC_CATALOG_TTL_SECONDS = 86_400;
