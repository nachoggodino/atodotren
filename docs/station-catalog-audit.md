# Madrid station catalog audit — 2026-12-06

Source: Neon project `anden-infinito-v2`, branch `main` (read-only audit), GitHub main at `4328551d63fd5cdc9012bcd11d944b76c647e81a`.

## Findings

- 95 active public catalog rows; 95 distinct internal station IDs, public IDs, Spanish slugs and case-insensitive Spanish labels.
- 95 core station rows, 95 distinct (network, public ID) keys, and 95 distinct case-insensitive names by network.
- 95 GTFS stop-to-station mappings; 95 distinct (feed version, stop ID) keys and 95 distinct mapped station IDs. All 95 use `renfe-stop-id-explicit-fallback`. No retained GTFS stop is unmapped and no core station lacks a mapping.
- No active same-network station pair is within 0.0005 degrees of both latitude and longitude of another station (coarse proximity screen, not proof of physical identity).
- Nine names have the redundant initial `Madrid-` prefix. Removing that prefix produces 95 distinct case-insensitive presentation labels; zero collisions in the current data.
- The production catalog derives from `core.station`, not the web fixture catalog. The static importer normalizes configured alias, stop code or stop ID into a stable key, rejects ambiguous retained stop mappings, and upserts stations on (network ID, public ID). Fixture stations are test data, not a second production catalog.
- The 12 raw public line codes currently all have display order zero. Natural code ordering puts C10 after C9, with C4/C8 variants preserved; no line identity changes.

## Decisions

Only presentation labels are shortened in web PostgreSQL response mappings. The stored GTFS and core names, stable public IDs, slugs, alias config, matching, aggregation, and importer remain unchanged. The database search continues to match the original full name. No database migration or production write is required. Future feeds may introduce new names or proximity ambiguities; rerun the audit after a static update rather than merging station identities automatically.

## Reproducible read-only checks

```sql
SELECT count(*) AS total,
       count(DISTINCT station_id) AS internal_ids,
       count(DISTINCT public_id) AS public_ids,
       count(DISTINCT slug_es) AS slugs,
       count(DISTINCT lower(name_es)) AS names,
       count(DISTINCT lower(regexp_replace(name_es, '^Madrid\\s*-\\s*', '', 'i'))) AS short_names
FROM api.station_catalog WHERE network_slug = 'madrid';

SELECT mapping_rule, count(*) FROM gtfs_static.stop_station_map GROUP BY mapping_rule;

SELECT count(*) AS unmapped
FROM gtfs_static.stop s
LEFT JOIN gtfs_static.stop_station_map m USING (feed_version_id, stop_id)
WHERE m.station_id IS NULL;

SELECT count(*) AS orphaned
FROM core.station s LEFT JOIN gtfs_static.stop_station_map m ON m.station_id=s.id
WHERE m.station_id IS NULL;

SELECT a.public_id, b.public_id, a.name_es, b.name_es
FROM core.station a JOIN core.station b
ON a.id < b.id AND a.network_id=b.network_id
AND abs(a.latitude-b.latitude)<0.0005
AND abs(a.longitude-b.longitude)<0.0005
WHERE a.is_active AND b.is_active;

SELECT public_code, display_order FROM api.line_catalog
WHERE network_slug='madrid'
ORDER BY display_order, length(substring(public_code from '[0-9]+')), public_code;
```

## History query note

The network-day view counts journeys rather than the stop-call observations used by Explore's trend: on the audit date the two views returned different denominators. Do not substitute journey aggregates for Explore's punctuality/mean/median. The landing trend reuses the existing grouped stop-call query and splits current/past ranges so the 300-second/3600-second history cache policies remain effective. At most 30 daily aggregate rows cross the database boundary on a cold load. Missing dates are presented as gaps, not zeros. The landing overview is not gated on completion of the historical query.
