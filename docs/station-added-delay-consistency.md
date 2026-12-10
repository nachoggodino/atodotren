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

## Proposed contract

Use a signed cumulative sum of the change in delay between consecutive stops, attributed to the downstream station. Include direct reported evidence as well as observed presence; do not treat propagated forecasts as observations or silently claim reported estimates are measured arrival times. Before changing the metric, verify the existing aggregate's treatment of not-yet-completed arrivals and decide whether the shared live metric needs a separate elapsed-arrival cutoff. Preserve historical aggregate semantics independently.

Prefer a bounded grouped query over the existing segment aggregate if its eligibility policy is acceptable. Both landing and detail should consume the same station-day totals, with the same cache snapshot (including service date), rather than separately computing sums or making one database query per station. Retain the minimum sample of 20 for the ranking only unless product decides otherwise; detail can still display low-volume stations with coverage information. The punctuality denominator remains all usable stop calls, not paired segments. Use a distinct cumulative-delay field and update the bilingual table explanation; do not store a sum in a field named meanDelaySeconds. Leave the line and historical rankings unchanged.

Sorting by cumulative delay changes ranking semantics: at the later snapshot, Alcobendas ranked second by mean but twentieth by sum among stations with at least 20 segment pairs (before applying the separate punctual-sample eligibility filter). Its absence from the five worst stations would be expected after such a change.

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

Investigation only: this branch has not changed runtime code, production grants or schema.
