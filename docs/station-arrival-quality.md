# Station arrival quality study — 2026-12-17

## Source audit

- Renfe publishes `VehiclePositions` and `TripUpdates` approximately every 20 seconds ([positions](https://data.renfe.com/dataset/ubicacion-vehiculos), [trip updates](https://data.renfe.com/dataset/horarios-viaje-cercanias)). Positions describe the present; they cannot establish future traffic regulation, signal stops, dwell or running time. GTFS-RT supports station-specific predictions but the producer does not publish an entire predicted itinerary in the observed samples.
- Production's retained Madrid filtered payloads from 2026-12-16 21:29:16/21:29:21 CET (same feed header) contain 120 trip updates (112 with exactly one stop update, 8 with none) and 112 vehicle positions. **None** of the stop updates nor current vehicle stops references Pozuelo (`10002`). This explains why a direct Pozuelo prediction was unavailable at that instant; it is not evidence that the stop prediction was discarded at that instant. The historical filtered payload intentionally does not retain platform labels or trip-level delay.
- Direct public JSON retrieved on 2026-12-17 around 00:50 CET: 13 vehicles, 7 with `PLATF` codes (5 stopped and 2 incoming), 5 in transit without codes, 1 stopped without code. All 10 trip updates contained exactly one arrival stop and a trip-level delay equal to that stop's delay in this sample; no departures. Some midnight delay values differed by approximately a day, so never trust the scalar without reconciling the service date and absolute arrival time. Overnight counts are not representative of peak service.
- [Adif's Pozuelo page](https://www.adif.es/w/10002-pozuelo) shows station arrivals and departures, line and track; [its public app](https://play.google.com/store/apps/details?id=com.adif.elcanomovil) describes real-time arrival/departure and tracks. A web-index snapshot labelled 21:29 from December 16 allowed a spot comparison; a direct HTTP fetch on December 17 returned 403, so no direct supported machine API or simultaneous live panel experiment has been established. A [public transparency response](https://cdn.transportes.gob.es/portal-web-drupal/RESOLUCIONESDENEGATORIAS/001-00109874_denegaciona_art.14.1.k.pdf#page=3) distinguishes public traveller interfaces from technical data provision to authorised parties. Do not bypass access restrictions.
- [RadarDeTrenes' documented API](https://radardetrenes.com/docs) is a possible intermediary under its attribution and cache conditions. A direct GET of `/api/v1/stations/10002/board-renfe` at 00:54 CET returned 200, but `source=renfe_official`, `mode=scheduled`, 22 arrivals and 22 departures, **all scheduled**. The production board returned zero upcoming active trains at 00:57. That result cannot establish equivalence with a live Adif panel. A second intermediary, LibTrain, returned 403. Neither is integrated.

## Spot comparison

Approximate same-time comparison on December 16 at 21:29 CET (matched by line, opposite origin/destination and order, not a shared official train ID). The historical first `STOPPED_AT` presence is a proxy for actual arrival, not a measured platform arrival.

| Train towards | Adif snapshot | Existing web estimate | First observed stop |
|---|---:|---:|---:|
| C10 Villalba | 21:44 | 21:44 | 21:44:11 |
| C10 Chamartín | 21:45 | 21:45 | 21:47:32 |
| C7 Alcalá | 21:47 | 21:49 | 21:49:11 |

This snapshot is not the reported passenger's 3-vs-8-minute incident; it does not prove either source is universally more accurate. It confirms the source divergence and that the Adif board offers additional data. Do not substitute estimates for the official display when synchronised official data is available. Compare arrivals versus departures consistently.

## Retrospective error study

Read-only production query over December 16 canonical calls with a recorded first stopped presence. For each actual proxy arrival, evaluate at actual minus 3, 5 and 10 minutes using only information captured by that cutoff. Station-specific source uses the most recent raw deduplicated `reported_prediction` for the target stop in the last 3 minutes; the upstream source uses the closest preceding stop with a raw prediction in the last 10 minutes and applies its time-derived (or provided) delay to the target timetable. The alternative uses the last preceding stop with observed stopped presence within the last 10 minutes plus the scheduled time difference to the target. For the four-station sample, also require a raw presence received by cutoff and enforce raw prediction source timestamp windows when supplied. Timetable is the unadjusted baseline. This is a retrospective approximation, not an exact replay of the current function: it cannot reconstruct every historical vehicle snapshot, cache or canonical selection; the same arrival proxy determines inclusion and cutoff, and coverage denominators vary. Error is absolute difference between the estimate and first stopped presence, not the physical panel's measured error.

Pozuelo, all 142 observed arrivals on December 16, five minutes before first observed presence:

| Method | Coverage | Mean absolute error (min) | P90 error (min) | ETA at least 5 min too late |
|---|---:|---:|---:|---:|
| Timetable | 142/142 | 9.49 | 24.31 | 1 |
| Recent station prediction | 58/142 | 2.21 | 4.22 | 0 |
| Upstream reported delay | 139/142 | 1.31 | 2.25 | 4 |
| Last observed stop + scheduled running time | 103/142 | 1.14 | 2.02 | 0 |

The direct source was present in 119/142 at the three-minute cutoff, only 58/142 at five minutes, and 1/142 at ten minutes. Relaxing its 3-minute historical-capture limit to 30 minutes at the three-minute cutoff covered just two more calls (121/142); an unconditional longer TTL does not solve the observed coverage problem. This does not rule out a separate live freshness issue for repeated identical evidence. The deduplication writer only updates `evidence_state.updated_at` when the semantic checksum changes; if direct inputs are repeated while unchanged, the historical model cannot distinguish republished predictions from removed predictions. A future latest-snapshot projection should retain publication freshness separately, never create redundant historical evidence.

Four stations (Pozuelo, Chamartín, Atocha Cercanías, Nuevos Ministerios), systematic every-third observed call from 05:30 to 22:00 UTC, 612 calls. At a three-minute cutoff:

| Method | Coverage | Mean absolute error (min) | P90 error (min) |
|---|---:|---:|---:|
| Recent station prediction | 474/612 | 1.24 | 2.27 |
| Upstream reported delay | 461/612 | 1.16 | 2.27 |
| Last observed stop + timetable segment | 460/612 | 1.01 | 2.00 |
| Direct, then upstream | 511/612 | 1.20 | 2.25 |
| Observed, then direct, then upstream | 512/612 | 1.04 | 2.02 |

The observed-first candidate improves mean error in this selected sample, but introduces four early errors of at least five minutes (versus zero for direct-first/upstream at the three-minute cutoff). It is not yet a production winner; compare paired cases and missed-train risk, across days and station types. Chamartín's timetable baseline also warrants a separate date/trip identity audit (large discrepancies); do not infer general network schedule accuracy from these selected calls.

## Recommended next step

1. Establish direct authorised panel access or validate an intermediary against the Adif board in operating hours (source identity, freshness, actual vs scheduled, direction, train ID, cancellations, platform); do not treat a scheduled fallback as a real-time panel. Cache on demand, use short TTL and respect quotas. No Pi-wide polling or extra historical warehouse needed for passenger display.
2. Compare the panel-vs-app prediction for a shared train and station at the same clock time, also recording actual stopped presence. For the official source unavailable case, test raw Renfe target predictions and the last observed stop + scheduled segment as an alternative to propagated prior delay. A position-based ETA would additionally need validated rail alignment, motion profile and station dwell; do not assume speed/straight-line distance is enough.
3. Label provenance rather than uncalibrated confidence percentages: official live station panel; Renfe prediction for that specific stop; estimate based on observed progress; estimate from preceding delay; timetable only (not real-time); unavailable. Where estimates disagree substantially or are expired, prefer an explicit uncertainty warning over an apparently exact countdown. For users deciding whether to catch a train, overestimating remaining time is particularly harmful; track signed late error separately from absolute error and coverage.
4. Keep evidence/history and prediction models separate; no changes to historical classification or ETA algorithm are included in the platform migration. The existing four source labels have been made more specific in the UI.


## Decision after the study (2026-12-17)

The board uses three ETA sources only: direct Renfe for the target (absolute arrival or target-specific delay), observed preceding stop plus scheduled segment, then a recent preceding delay. This places the source that updates for the particular target first, as its coverage increases from 58/142 at five minutes to 119/142 at three minutes in Pozuelo. Observed progress is the second source due to preliminary accuracy and stable real-world anchoring. Different denominators and the one-day sample do not establish that it is universally better than direct Renfe. The timetable can still be shown as an explicitly scheduled clock time if all three are unavailable, never as a countdown. No new Adif integration or live-snapshot freshness store has been added; the existing conservative expiration remains. Treat these priority rules as a candidate to validate in production, not calibrated confidence.
