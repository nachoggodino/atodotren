import type { RankingItem } from "@/lib/domain/contracts";
import { LANDING_RANKING_LIMIT, LANDING_RANKING_MIN_SAMPLE } from "@/lib/domain/landing-rankings";
import { MADRID_NETWORK } from "@/lib/domain/network";
import { stationDisplayName } from "@/lib/domain/station-names";
import type { PostgresClient, RawPostgresRow } from "./client";

function count(value: unknown): number {
  const parsed = Number(value);
  if (value === null || value === undefined || !Number.isSafeInteger(parsed) || parsed < 0) throw new Error("Invalid landing ranking count");
  return parsed;
}

function stationItem(row: RawPostgresRow): RankingItem {
  const { id, label } = row;
  if (typeof id !== "string" || typeof label !== "string") throw new Error("Invalid landing ranking identity");
  const sample = count(row.sample);
  const delaySum = Number(row.delay_sum);
  if (row.delay_sum === null || row.delay_sum === undefined || !Number.isSafeInteger(delaySum) || sample < LANDING_RANKING_MIN_SAMPLE) throw new Error("Invalid landing ranking delay");
  const punctualSample = count(row.punctual_sample);
  const punctualCount = count(row.punctual_count);
  if (punctualCount > punctualSample) throw new Error("Invalid landing punctuality");
  return { id, label: stationDisplayName(label), sample, meanDelaySeconds: Math.round(delaySum / sample), punctuality: punctualSample >= LANDING_RANKING_MIN_SAMPLE ? punctualCount / punctualSample : null };
}

export async function readLandingStationRankings(client: PostgresClient, from: string, to: string): Promise<readonly RankingItem[]> {
  // Segment delay uses paired stops; station punctuality uses all valid stop calls.
  const rows = await client.query(
    `WITH stop_totals AS (
       SELECT station_id, sum(valid_delay_observations)::bigint AS sample,
         sum(punctual_count)::bigint AS punctual_count
       FROM api.history_station_hour
       WHERE network_slug = $1 AND service_date BETWEEN $2::date AND $3::date
       GROUP BY station_id
     ), station_deltas AS (
       SELECT to_station_id AS id, sum(valid_delay_observations)::bigint AS sample,
         sum(signed_delay_sum)::bigint AS delay_sum
       FROM api.history_segment_hour
       WHERE network_slug = $1 AND service_date BETWEEN $2::date AND $3::date
       GROUP BY to_station_id
       HAVING sum(valid_delay_observations) >= $4
     )
     SELECT delta.id, catalog.name_es AS label, delta.sample, delta.delay_sum,
       stops.sample AS punctual_sample, stops.punctual_count
     FROM station_deltas AS delta
     JOIN stop_totals AS stops ON stops.station_id = delta.id AND stops.sample >= $4
     JOIN api.station_catalog AS catalog ON catalog.network_slug = $1 AND catalog.public_id = delta.id
     ORDER BY delta.delay_sum::numeric / delta.sample DESC, delta.id
     LIMIT $5`,
    [MADRID_NETWORK.slug, from, to, LANDING_RANKING_MIN_SAMPLE, LANDING_RANKING_LIMIT],
  );
  return rows.map(stationItem);
}
