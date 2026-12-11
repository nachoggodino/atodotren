import type { LocalizedSlug, RankingItem, StationAddedDelayMetrics } from "@/lib/domain/contracts";
import { LANDING_RANKING_LIMIT, LANDING_RANKING_MIN_SAMPLE } from "@/lib/domain/landing-rankings";
import { LIVE_CACHE_SECONDS, liveCacheWindow } from "@/lib/domain/live-policy";
import { MADRID_NETWORK } from "@/lib/domain/network";
import { stationDisplayName } from "@/lib/domain/station-names";
import { cacheKey, createCache } from "../cache";
import type { PostgresClient, RawPostgresRow } from "./client";

interface StationAddedDelayRow extends StationAddedDelayMetrics {
  readonly id: string;
  readonly label: string;
  readonly slug: LocalizedSlug;
  readonly punctualSample: number;
  readonly punctuality: number | null;
}

function count(value: unknown): number {
  const parsed = Number(value);
  if (value === null || value === undefined || !Number.isSafeInteger(parsed) || parsed < 0) throw new Error("Invalid station added delay count");
  return parsed;
}

function stationItem(row: RawPostgresRow): StationAddedDelayRow {
  const { id, label, slug_es, slug_en } = row;
  if (typeof id !== "string" || typeof label !== "string" || typeof slug_es !== "string" || typeof slug_en !== "string") throw new Error("Invalid station added delay identity");
  const sample = count(row.sample);
  const delaySum = Number(row.delay_sum);
  if (row.delay_sum === null || row.delay_sum === undefined || !Number.isSafeInteger(delaySum) || sample === 0) throw new Error("Invalid station added delay");
  const punctualSample = count(row.punctual_sample);
  const punctualCount = count(row.punctual_count);
  if (punctualCount > punctualSample) throw new Error("Invalid landing punctuality");
  return {
    id, label: stationDisplayName(label), slug: { es: slug_es, en: slug_en }, addedDelaySample: sample,
    totalAddedDelaySeconds: delaySum, meanAddedDelaySeconds: Math.round(delaySum / sample),
    punctualSample, punctuality: punctualSample >= LANDING_RANKING_MIN_SAMPLE ? punctualCount / punctualSample : null,
  };
}

export interface StationAddedDelayRepository {
  rankings(date: string, now?: Date): Promise<readonly RankingItem[]>;
  station(id: string, date: string, now: Date): Promise<StationAddedDelayMetrics>;
}

export function createStationAddedDelayRepository(client: PostgresClient): StationAddedDelayRepository {
  const getCached = createCache();

  async function snapshot(date: string, now: Date): Promise<readonly StationAddedDelayRow[]> {
    return getCached(cacheKey([date, liveCacheWindow(now)]), LIVE_CACHE_SECONDS, async () => {
      // Only one scalar row per station; both views use the exact same paired-stop snapshot.
      // Punctuality retains the independent stop-call denominator.
      const rows = await client.query(
        `WITH stop_totals AS (
           SELECT station_id, sum(valid_delay_observations)::bigint AS sample,
             sum(punctual_count)::bigint AS punctual_count
           FROM api.history_station_hour
           WHERE network_slug = $1 AND service_date = $2::date
           GROUP BY station_id
         )
         SELECT delta.station_id AS id, catalog.name_es AS label, catalog.slug_es, catalog.slug_en, delta.sample, delta.delay_sum,
           coalesce(stops.sample, 0)::bigint AS punctual_sample,
           coalesce(stops.punctual_count, 0)::bigint AS punctual_count
         FROM api.station_added_delay_day($2::date, $3::timestamptz) AS delta
         LEFT JOIN stop_totals AS stops ON stops.station_id = delta.station_id
         JOIN api.station_catalog AS catalog ON catalog.network_slug = $1 AND catalog.public_id = delta.station_id
         ORDER BY delta.delay_sum::numeric / delta.sample DESC, delta.station_id`,
        [MADRID_NETWORK.slug, date, now.toISOString()],
      );
      return rows.map(stationItem);
    });
  }

  return {
    async rankings(date, now = new Date()) {
      return (await snapshot(date, now))
        .filter((row) => row.addedDelaySample >= LANDING_RANKING_MIN_SAMPLE && row.punctualSample >= LANDING_RANKING_MIN_SAMPLE)
        .slice(0, LANDING_RANKING_LIMIT)
        .map((row) => ({ id: row.id, label: row.label, slug: row.slug, sample: row.addedDelaySample, meanDelaySeconds: row.meanAddedDelaySeconds, punctuality: row.punctuality }));
    },
    async station(id, date, now) {
      const row = (await snapshot(date, now)).find((candidate) => candidate.id === id);
      return row === undefined
        ? { totalAddedDelaySeconds: 0, meanAddedDelaySeconds: null, addedDelaySample: 0 }
        : { totalAddedDelaySeconds: row.totalAddedDelaySeconds, meanAddedDelaySeconds: row.meanAddedDelaySeconds, addedDelaySample: row.addedDelaySample };
    },
  };
}
