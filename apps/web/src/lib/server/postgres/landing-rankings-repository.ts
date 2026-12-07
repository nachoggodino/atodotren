import type { LandingRankings, RankingItem } from "@/lib/domain/contracts";
import { MADRID_NETWORK } from "@/lib/domain/network";
import { stationDisplayName } from "@/lib/domain/station-names";
import type { PostgresClient, RawPostgresRow } from "./client";

const MIN_SAMPLE = 20;
const LIMIT = 5;

function count(value: unknown): number {
  const parsed = Number(value);
  if (value === null || value === undefined || !Number.isSafeInteger(parsed) || parsed < 0) throw new Error("Invalid landing ranking count");
  return parsed;
}

function item(row: RawPostgresRow): RankingItem {
  const { id, label, kind } = row;
  if (typeof id !== "string" || typeof label !== "string") throw new Error("Invalid landing ranking identity");
  const sample = count(row.sample);
  const delaySum = Number(row.delay_sum);
  if (row.delay_sum === null || row.delay_sum === undefined || !Number.isSafeInteger(delaySum) || sample < MIN_SAMPLE) throw new Error("Invalid landing ranking delay");
  const punctualSample = count(row.punctual_sample);
  const punctualCount = count(row.punctual_count);
  if (punctualCount > punctualSample) throw new Error("Invalid landing punctuality");
  return {
    id,
    label: kind === "station" ? stationDisplayName(label) : label,
    sample,
    meanDelaySeconds: Math.round(delaySum / sample),
    punctuality: punctualSample >= MIN_SAMPLE ? punctualCount / punctualSample : null,
  };
}

export async function readLandingRankings(client: PostgresClient, from: string, to: string): Promise<LandingRankings> {
  // The station-hour public view contains stop calls. Group it once for both station
  // and line punctuality; the line-day view instead counts journeys.
  // Segment sums retain signed delay changes and their own paired-stop denominator.
  const rows = await client.query(
    `WITH stop_totals AS (
       SELECT station_id, line_slug,
         sum(valid_delay_observations)::bigint AS sample,
         sum(punctual_count)::bigint AS punctual_count,
         sum(signed_delay_sum)::bigint AS delay_sum
       FROM api.history_station_hour
       WHERE network_slug = $1 AND service_date BETWEEN $2::date AND $3::date
       GROUP BY GROUPING SETS ((station_id), (line_slug))
     ), station_deltas AS (
       SELECT to_station_id AS id,
         sum(valid_delay_observations)::bigint AS sample,
         sum(signed_delay_sum)::bigint AS delay_sum
       FROM api.history_segment_hour
       WHERE network_slug = $1 AND service_date BETWEEN $2::date AND $3::date
       GROUP BY to_station_id
       HAVING sum(valid_delay_observations) >= $4
     ), worst_stations AS (
       SELECT 'station' AS kind, delta.id, catalog.name_es AS label, delta.sample, delta.delay_sum,
         stops.sample AS punctual_sample, stops.punctual_count,
         -(delta.delay_sum::numeric / delta.sample) AS sort_value
       FROM station_deltas AS delta
       JOIN stop_totals AS stops ON stops.station_id = delta.id AND stops.sample >= $4
       JOIN api.station_catalog AS catalog ON catalog.network_slug = $1 AND catalog.public_id = delta.id
       ORDER BY sort_value, delta.id
       LIMIT $5
     ), worst_lines AS (
       SELECT 'line' AS kind, stops.line_slug AS id, catalog.public_code AS label, stops.sample, stops.delay_sum,
         stops.sample AS punctual_sample, stops.punctual_count,
         stops.punctual_count::numeric / stops.sample AS sort_value
       FROM stop_totals AS stops
       JOIN api.line_catalog AS catalog ON catalog.network_slug = $1 AND catalog.slug = stops.line_slug
       WHERE stops.line_slug IS NOT NULL AND stops.sample >= $4
       ORDER BY sort_value, stops.delay_sum::numeric / stops.sample DESC, stops.line_slug
       LIMIT $5
     )
     SELECT kind, id, label, sample, delay_sum, punctual_sample, punctual_count
     FROM (SELECT * FROM worst_stations UNION ALL SELECT * FROM worst_lines) AS rankings
     ORDER BY kind, sort_value, CASE WHEN kind = 'line' THEN delay_sum::numeric / sample END DESC, id`,
    [MADRID_NETWORK.slug, from, to, MIN_SAMPLE, LIMIT],
  );
  return {
    stations: rows.filter((row) => row.kind === "station").map(item),
    lines: rows.filter((row) => row.kind === "line").map(item),
  };
}
