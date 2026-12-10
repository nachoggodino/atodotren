# Station added-delay consistency: investigation

Date: 2026-12-10. Production reads only, Neon project anden-infinito-v2, main. No database changes.

## Reproduction

Station public ID 19003, Alcobendas-San Sebastián de los Reyes, incoming segment Valdelasfuentes (19002), C4a.

At 13:59:45 UTC the published segment aggregate contained 26 usable pairs and 4,200 signed seconds; the landing displayed round(4200 / 26) = 162 seconds. Reproducing the body of api.station_live_day_metrics against canonical rows returned three usable pairs and 960 seconds. A subsequent read returned 27 canonical pairs (4,260 seconds): three observed at both ends (960 s), and 24 reported-only at Alcobendas with observed presence upstream (3,300 s). All 27 had scheduled arrival before the query time. A later aggregate read also contained 27 pairs and 4,260 seconds. The web function itself was not executable under the diagnostic role; its installed definition was inspected and its read-only body reproduced.

## Causes

- apps/web/src/lib/server/postgres/landing-rankings-repository.ts divides the signed sum by the sample and sorts by that mean.
- migrations/0022_web_station_added_delay.sql defines a cumulative signed sum and requires first_stopped_presence_at at both ends in addition to usable selected evidence. This excludes many terminus arrivals even though Renfe reported them.
- migrations/0006_aggregation_retention.sql uses adjacent stops with selected delays and evidence status reported_only or observed_presence; it does not require stopped presence. This matches the published methodology (usable evidence at both ends).
- services.ts uses a 300-second history cache for the landing station ranking and a 30-second live cache for the station page.
- Across the canonical pairs on today's date, a diagnostic found 7,646 usable pairs, 5,279 with observed presence at both ends, 2 with future scheduled arrivals and 6 with future reported arrivals. These are counts from canonical rows, not a proof of which future rows are in the published aggregates.

## Accepted contract (product decision)

Use the signed arithmetic mean of downstream-minus-upstream delay over valid consecutive stop pairs. Five trains adding 60 seconds and one recovering 120 seconds produce (300 - 120) / 6 = 30 seconds. Reported evidence is sufficient without physical presence. For reported-only calls the reported arrival time, or scheduled arrival plus selected reported delay, must have elapsed at the snapshot cutoff. This does not claim that a Renfe estimate is a physically observed arrival.

Both screens consume one station-day snapshot through a bounded, set-based PostgreSQL function and repository. The function returns only a station ID, count and signed sum, never train-level data. A read-only reproduction against production returned 27 pairs, 4,260 seconds and a rounded mean of 158 seconds for Alcobendas. EXPLAIN ANALYZE for all stations returned 91 rows in about 25 ms on a warm cache; measure the production function and load before rollout. The legacy API sum stays available under its original field, now alongside the mean and its sample count; the UI uses the mean. No valid pairs display an unknown value, not zero. Ranking continues to use the 20-pair minimum and exact signed mean; punctuality retains the existing independent stop-call denominator.

The shared repository cache and live station cache use the same 30-second window and Madrid service date. Separate server instances can still observe different data during an ingestion update. Historical aggregates and Raspberry worker logic remain unchanged.

## Reproduction query

```sql
SELECT to_station_id, sum(valid_delay_observations) AS pairs,
       sum(signed_delay_sum) AS total_seconds,
       round(sum(signed_delay_sum)::numeric /
             nullif(sum(valid_delay_observations),0)) AS mean_seconds
FROM api.history_segment_hour
WHERE network_slug = 'madrid'
  AND service_date = DATE '2026-12-10'
  AND to_station_id = '19003'
GROUP BY to_station_id;
```

The migration 0022 function body can be evaluated as a SELECT with the same station ID, date and cutoff, using the diagnostic role if it can read core tables. Do not change grants for investigation.

## Verification before merging a fix

- SQL/adapter contract: matching landing and station totals for the same snapshot, including reported-only pairs, negative deltas, no valid pairs, and exclusion of invalid/canceled/missing adjacent stops.
- Explicit future-arrival and evidence eligibility behavior; no unacknowledged change to historical statistics.
- Verify ranking uses the displayed signed total, punctuality stays per stop, and insufficient sample handling is unchanged where appropriate.
- Use existing test owners as described in TESTING.md. Check query plans and bounded transfer before rollout. No worker rewrite or migration should be introduced unless justified by the shared data contract.

Implementation uses a new additive migration; apply it before deploying the new web code. No production changes were made during investigation.
