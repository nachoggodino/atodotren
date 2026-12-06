-- Version-scoped static topology and bounded matrix identity. Keep v1 intact.
SET LOCAL ROLE atodotren_migration_admin;

CREATE VIEW api.active_feed_version WITH (security_barrier = true) AS
SELECT network.slug AS network_slug, version.id AS feed_version_id, version.previous_feed_version_id
FROM gtfs_static.feed_version AS version
JOIN core.network AS network ON network.id = version.network_id
WHERE network.is_active AND version.status = 'active';

CREATE VIEW api.schematic_pattern_stop_versioned WITH (security_barrier = true) AS
SELECT network.slug AS network_slug, line.slug AS line_slug, line.public_code,
  branch.slug AS branch_slug, pattern.public_id AS pattern_id, pattern.direction,
  pattern_stop.stop_order, station.public_id AS station_id, station.slug_es AS station_slug_es,
  station.slug_en AS station_slug_en, station.name_es AS station_name_es, station.name_en AS station_name_en,
  mapping.feed_version_id
FROM (SELECT DISTINCT feed_version_id, service_pattern_id FROM gtfs_static.trip_pattern_map) AS mapping
JOIN core.service_pattern AS pattern ON pattern.id = mapping.service_pattern_id
JOIN core.service_pattern_stop AS pattern_stop ON pattern_stop.service_pattern_id = pattern.id
JOIN core.branch AS branch ON branch.id = pattern.branch_id
JOIN core.line AS line ON line.id = branch.line_id
JOIN core.network AS network ON network.id = line.network_id
JOIN core.station AS station ON station.id = pattern_stop.station_id
JOIN gtfs_static.feed_version AS version ON version.id = mapping.feed_version_id
WHERE version.status IN ('active', 'superseded');

CREATE OR REPLACE FUNCTION api.recent_line_matrix_v2(requested_line_slug text, requested_service_date date, row_limit integer DEFAULT 4000)
RETURNS TABLE (
  service_date date,
  journey_id bigint,
  source_trip_id text,
  direction smallint,
  lifecycle_status text,
  stop_sequence integer,
  station_id text,
  station_slug_es text,
  station_slug_en text,
  station_name_es text,
  station_name_en text,
  scheduled_arrival_at timestamptz,
  renfe_arrival_at timestamptz,
  selected_delay_seconds integer,
  evidence_status text,
  evidence_selected_captured_at timestamptz,
  pattern_id text,
  feed_version_id bigint
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, core
AS $function$
DECLARE
  bounded_limit integer := greatest(1, least(COALESCE(row_limit, 4000), 6000));
BEGIN
  IF requested_service_date IS NULL
    OR requested_service_date < (CURRENT_TIMESTAMP AT TIME ZONE 'Europe/Madrid')::date - 30
    OR requested_service_date > (CURRENT_TIMESTAMP AT TIME ZONE 'Europe/Madrid')::date
  THEN
    RAISE EXCEPTION 'Requested matrix date is outside the 30-day detailed-data window';
  END IF;
  RETURN QUERY
  SELECT
    journey.service_date,
    journey.id,
    journey.source_trip_id,
    COALESCE(journey.direction, pattern.direction),
    journey.lifecycle_status,
    stop.stop_sequence,
    station.public_id,
    station.slug_es,
    station.slug_en,
    station.name_es,
    station.name_en,
    stop.scheduled_arrival_at,
    stop.renfe_arrival_at,
    stop.selected_delay_seconds,
    stop.evidence_status,
    stop.evidence_selected_captured_at,
    pattern.public_id,
    journey.feed_version_id
  FROM core.journey AS journey
  JOIN core.service_pattern AS pattern ON pattern.id = journey.service_pattern_id
  JOIN core.line AS line ON line.id = journey.line_id
  JOIN core.journey_stop AS stop
    ON stop.service_date = journey.service_date AND stop.journey_id = journey.id
  JOIN core.station AS station ON station.id = stop.station_id
  WHERE journey.service_date = requested_service_date AND line.slug = requested_line_slug
  ORDER BY journey.scheduled_start_at, journey.id, stop.stop_sequence
  LIMIT bounded_limit;
END
$function$;

REVOKE ALL ON FUNCTION api.recent_line_matrix_v2(text,date,integer) FROM PUBLIC;
GRANT SELECT ON api.active_feed_version, api.schematic_pattern_stop_versioned TO atodotren_web_reader;
GRANT EXECUTE ON FUNCTION api.recent_line_matrix_v2(text,date,integer) TO atodotren_web_reader;
