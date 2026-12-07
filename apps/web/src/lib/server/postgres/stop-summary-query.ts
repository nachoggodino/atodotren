import type { HistoryFilters } from "@/lib/domain/contracts";
import { MADRID_NETWORK } from "@/lib/domain/network";

type Scope = "network" | "line" | "station";

/** Day summaries are always stop-call aggregates, never final journey outcomes.
 * Group by line for the live overview, returning one row per line and service day.
 */
export function stopSummaryQuery(kind: Scope, filters: HistoryFilters, id: string | null = null, groupLines = false): { readonly sql: string; readonly values: readonly unknown[] } {
  const view = kind === "network" && !groupLines ? "history_network_hour" : "history_station_hour";
  const values: unknown[] = [MADRID_NETWORK.slug, filters.from, filters.to];
  const clauses = ["network_slug = $1", "service_date BETWEEN $2::date AND $3::date"];
  if (kind !== "network") {
    if (id === null) throw new Error("Missing stop summary context");
    values.push(id);
    clauses.push(`${kind === "line" ? "line_slug" : "station_id"} = $${values.length}`);
  }
  if (filters.weekdays.length > 0) {
    values.push([...filters.weekdays]);
    clauses.push(`extract(dow FROM service_date)::integer = ANY($${values.length}::integer[])`);
  }
  if (filters.hour !== null) {
    values.push(filters.hour, filters.hourTo ?? filters.hour);
    clauses.push(`scheduled_hour BETWEEN $${values.length - 1} AND $${values.length}`);
  }
  if (filters.direction !== null) {
    values.push(filters.direction);
    clauses.push(`direction = $${values.length}`);
  }
  const keys = groupLines ? "service_date, line_slug" : "service_date";
  const filteredKeys = groupLines ? "filtered.service_date, filtered.line_slug" : "filtered.service_date";
  return {
    values,
    sql: `WITH filtered AS (
      SELECT ${keys}, scheduled_opportunities, valid_delay_observations, punctual_count,
        signed_delay_sum, canceled_count, missing_evidence_count, delay_histogram,
        aggregate_algorithm_version, aggregate_algorithm_version_max
      FROM api.${view}
      WHERE ${clauses.join(" AND ")}
    ), scalar AS (
      SELECT ${keys}, sum(scheduled_opportunities)::bigint AS scheduled_opportunities,
        sum(valid_delay_observations)::bigint AS valid_delay_observations,
        sum(punctual_count)::bigint AS punctual_count,
        sum(signed_delay_sum)::bigint AS signed_delay_sum,
        sum(canceled_count)::bigint AS canceled_count,
        sum(missing_evidence_count)::bigint AS missing_evidence_count,
        min(aggregate_algorithm_version) AS aggregate_algorithm_version,
        max(aggregate_algorithm_version_max) AS aggregate_algorithm_version_max
      FROM filtered GROUP BY ${keys}
    ), histogram AS (
      SELECT ${keys}, array_agg(bucket_total ORDER BY ordinality) AS delay_histogram
      FROM (
        SELECT ${filteredKeys}, bucket.ordinality, sum(bucket.value)::bigint AS bucket_total
        FROM filtered
        CROSS JOIN LATERAL unnest(filtered.delay_histogram) WITH ORDINALITY AS bucket(value, ordinality)
        GROUP BY ${filteredKeys}, bucket.ordinality
      ) AS bucket_totals GROUP BY ${keys}
    )
    SELECT scalar.*, histogram.delay_histogram
    FROM scalar JOIN histogram USING (${keys}) ORDER BY ${keys}`,
  };
}

export function currentStopSummaryQuery(date: string, lineSlug?: string) {
  const filters = { from: date, to: date, weekdays: [], hour: null, direction: null } as const;
  return lineSlug === undefined ? stopSummaryQuery("network", filters, null, true) : stopSummaryQuery("line", filters, lineSlug);
}
