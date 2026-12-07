import type { LandingRankingCandidates, RankingItem } from "@/lib/domain/contracts";
import { LANDING_RANKING_LIMIT } from "@/lib/domain/landing-rankings";
import { MADRID_NETWORK } from "@/lib/domain/network";
import { stationDisplayName } from "@/lib/domain/station-names";
import type { PostgresClient, RawPostgresRow } from "./client";

const MIN_SAMPLE = 20;

function count(value: unknown): number {
  const parsed = Number(value);
  if (value === null || value === undefined || !Number.isSafeInteger(parsed) || parsed < 0) throw new Error("Invalid landing ranking count");
  return parsed;
}

function stopMetrics(row: RawPostgresRow): Omit<RankingItem, "punctuality"> {
  const { id, label, kind } = row;
  if (typeof id !== "string" || typeof label !== "string") throw new Error("Invalid landing ranking identity");
  const sample = count(row.sample);
  const delaySum = Number(row.delay_sum);
  if (row.delay_sum === null || row.delay_sum === undefined || !Number.isSafeInteger(delaySum) || sample < MIN_SAMPLE) throw new Error("Invalid landing ranking delay");
  return {
    id,
    label: kind === "station" ? stationDisplayName(label) : label,
    sample,
    meanDelaySeconds: Math.round(delaySum / sample),
  };
}

function stationItem(row: RawPostgresRow): RankingItem {
  const punctualSample = count(row.punctual_sample);
  const punctualCount = count(row.punctual_count);
  if (punctualCount > punctualSample) throw new Error("Invalid landing punctuality");
  return { ...stopMetrics(row), punctuality: punctualSample >= MIN_SAMPLE ? punctualCount / punctualSample : null };
}

export async function readLandingRankingCandidates(client: PostgresClient, from: string, to: string): Promise<LandingRankingCandidates> {
  // The station-hour view counts stop calls. Return every eligible line so the
  // current journey punctuality already loaded by the landing overview can rank them.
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
     ), line_candidates AS (
       SELECT 'line' AS kind, stops.line_slug AS id, catalog.public_code AS label, stops.sample, stops.delay_sum,
         NULL::bigint AS punctual_sample, NULL::bigint AS punctual_count,
         NULL::numeric AS sort_value
       FROM stop_totals AS stops
       JOIN api.line_catalog AS catalog ON catalog.network_slug = $1 AND catalog.slug = stops.line_slug
       WHERE stops.line_slug IS NOT NULL AND stops.sample >= $4
     )
     SELECT kind, id, label, sample, delay_sum, punctual_sample, punctual_count
     FROM (SELECT * FROM worst_stations UNION ALL SELECT * FROM line_candidates) AS rankings
     ORDER BY kind, sort_value, id`,
    [MADRID_NETWORK.slug, from, to, MIN_SAMPLE, LANDING_RANKING_LIMIT],
  );
  return {
    stations: rows.filter((row) => row.kind === "station").map(stationItem),
    lines: rows.filter((row) => row.kind === "line").map(stopMetrics),
  };
}
