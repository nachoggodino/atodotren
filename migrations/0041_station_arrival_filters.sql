-- Selection is performed on complete candidate calls before ranking and the ten-call cap.
-- Keep the previous four-argument function as a compatibility wrapper.
SET LOCAL ROLE atodotren_migration_admin;

CREATE FUNCTION api.upcoming_station_arrivals_filtered(
  requested_network_slug text,
  requested_station_id text,
  row_limit integer,
  requested_at timestamptz,
  requested_line_slugs text[],
  requested_following_station_id text
)
RETURNS TABLE (
  state_key text, captured_at timestamptz, service_date date, source_trip_id text,
  vehicle_id text, line_slug text, public_code text, line_name_es text, line_name_en text,
  current_stop_sequence integer, current_status text, vehicle_source_at timestamptz,
  journey_id bigint, pattern_id text, direction smallint, headsign text,
  current_station_id text, current_station_slug_es text, current_station_slug_en text,
  current_station_name_es text, current_station_name_en text,
  previous_station_id text, previous_station_slug_es text, previous_station_slug_en text,
  previous_station_name_es text, previous_station_name_en text,
  next_station_id text, next_station_slug_es text, next_station_slug_en text,
  next_station_name_es text, next_station_name_en text,
  origin_station_id text, origin_station_slug_es text, origin_station_slug_en text,
  origin_station_name_es text, origin_station_name_en text,
  destination_station_id text, destination_station_slug_es text, destination_station_slug_en text,
  destination_station_name_es text, destination_station_name_en text,
  last_stopped_station_id text, last_stopped_station_slug_es text, last_stopped_station_slug_en text,
  last_stopped_station_name_es text, last_stopped_station_name_en text,
  previous_observed_presence_at timestamptz,
  latest_usable_delay integer, latest_delay_source_at timestamptz,
  station_scheduled_arrival_at timestamptz, station_reported_arrival_at timestamptz,
  station_expected_arrival_at timestamptz, arrival_source text, target_stop_sequence integer,
  platform_code text, following_stations jsonb, reported_platform_code text
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, core, gtfs_static, ingest
AS $function$
WITH network_context AS (
  SELECT n.id, n.timezone, (requested_at AT TIME ZONE n.timezone)::date AS today, s.id AS station_id
  FROM core.network n
  JOIN core.station s ON s.network_id = n.id
  WHERE n.slug = requested_network_slug AND s.public_id = requested_station_id AND n.is_active
), latest_vehicle_poll AS (
  SELECT p.captured_at FROM ingest.poll_run p
  WHERE p.feed_kind = 'vehicle_positions' AND p.result_class = 'success'
    AND p.captured_at BETWEEN requested_at - interval '120 seconds' AND requested_at + interval '30 seconds'
  ORDER BY p.captured_at DESC, p.id DESC LIMIT 1
), candidates AS (
  SELECT t.service_date, t.journey_id, t.stop_sequence, t.feed_version_id, t.source_stop_id,
    j.source_trip_id, j.line_id, j.service_pattern_id, j.direction,
    t.scheduled_arrival_at,
    v.state_key, v.vehicle_id, v.captured_at AS vehicle_captured_at,
    v.vehicle_timestamp, v.current_stop_sequence, v.current_station_id, v.current_status,
    CASE WHEN v.current_stop_sequence = t.stop_sequence AND v.current_station_id = t.station_id
      AND v.current_stop_id = t.source_stop_id
      AND v.reported_platform_captured_at = v.captured_at
      AND v.current_status IN ('INCOMING_AT', 'IN_TRANSIT_TO')
      THEN v.reported_platform_code END AS reported_platform_code,
    t.evidence_selected_captured_at AS target_captured_at,
    CASE WHEN prediction.source = 'reported' THEN t.renfe_arrival_at END AS reported_arrival,
    extract(epoch FROM prediction.estimated_at - t.scheduled_arrival_at)::integer AS delay_seconds,
    prediction.source_at AS delay_source_at,
    prediction.source,
    prediction.estimated_at
  FROM network_context n
  JOIN core.journey_stop t ON t.station_id = n.station_id AND t.service_date IN (n.today, n.today - 1)
  JOIN core.journey j ON j.service_date = t.service_date AND j.id = t.journey_id AND j.network_id = n.id
  LEFT JOIN LATERAL (
    SELECT state.*
    FROM ingest.live_vehicle_state state
    JOIN latest_vehicle_poll poll ON poll.captured_at = state.captured_at
    WHERE state.feed_version_id = j.feed_version_id AND state.source_trip_id = j.source_trip_id
      AND state.service_date = j.service_date AND state.start_time IS NOT DISTINCT FROM j.start_time
      AND (state.vehicle_timestamp IS NULL OR to_timestamp(state.vehicle_timestamp)
        BETWEEN requested_at - interval '120 seconds' AND requested_at + interval '30 seconds')
    ORDER BY state.captured_at DESC, state.vehicle_timestamp DESC NULLS LAST, state.state_key LIMIT 1
  ) v ON true
  CROSS JOIN LATERAL (
    SELECT t.evidence_status = 'reported_only' AND t.stop_relationship <> 'NO_DATA'
      AND t.evidence_selected_captured_at BETWEEN requested_at - interval '180 seconds' AND requested_at
      AND COALESCE(t.evidence_selected_source_at, t.evidence_selected_captured_at)
        BETWEEN requested_at - interval '180 seconds' AND requested_at + interval '30 seconds' AS target_fresh
  ) freshness
  CROSS JOIN LATERAL (
    SELECT CASE WHEN freshness.target_fresh THEN COALESCE(t.renfe_arrival_at,
      t.scheduled_arrival_at + make_interval(secs => t.selected_delay_seconds)) END AS estimated_at
  ) direct
  LEFT JOIN LATERAL (
    SELECT p.first_stopped_presence_at AS source_at,
      p.first_stopped_presence_at + (t.scheduled_arrival_at - p.scheduled_arrival_at) AS estimated_at
    FROM core.journey_stop p
    WHERE v.state_key IS NOT NULL AND (direct.estimated_at IS NULL OR direct.estimated_at < requested_at)
      AND p.service_date = t.service_date AND p.journey_id = t.journey_id
      AND p.stop_sequence < t.stop_sequence
      AND p.evidence_status = 'observed_presence'
      AND p.first_stopped_presence_at BETWEEN requested_at - interval '10 minutes' AND requested_at
      AND p.scheduled_arrival_at < t.scheduled_arrival_at
    ORDER BY p.stop_sequence DESC LIMIT 1
  ) observed ON true
  LEFT JOIN LATERAL (
    SELECT t.scheduled_arrival_at + make_interval(secs => p.selected_delay_seconds) AS estimated_at,
      COALESCE(p.evidence_selected_source_at, p.evidence_selected_captured_at) AS source_at
    FROM core.journey_stop p
    WHERE v.state_key IS NOT NULL AND (direct.estimated_at IS NULL OR direct.estimated_at < requested_at)
      AND (observed.estimated_at IS NULL OR observed.estimated_at < requested_at)
      AND p.service_date = t.service_date AND p.journey_id = t.journey_id
      AND p.stop_sequence < t.stop_sequence AND p.selected_delay_seconds IS NOT NULL
      AND p.evidence_status IN ('reported_only', 'observed_presence') AND p.stop_relationship <> 'NO_DATA'
      AND p.evidence_selected_captured_at BETWEEN requested_at - interval '10 minutes' AND requested_at
      AND COALESCE(p.evidence_selected_source_at, p.evidence_selected_captured_at)
        BETWEEN requested_at - interval '10 minutes' AND requested_at + interval '30 seconds'
    ORDER BY p.stop_sequence DESC LIMIT 1
  ) prior ON true
  LEFT JOIN LATERAL (
    SELECT candidate.source, candidate.estimated_at, candidate.source_at
    FROM (VALUES
      (1, 'reported', direct.estimated_at, COALESCE(t.evidence_selected_source_at, t.evidence_selected_captured_at)),
      (2, 'observed', observed.estimated_at, observed.source_at),
      (3, 'train-delay', prior.estimated_at, prior.source_at)
    ) candidate(priority, source, estimated_at, source_at)
    WHERE candidate.estimated_at >= requested_at
    ORDER BY candidate.priority LIMIT 1
  ) prediction ON true
  WHERE (COALESCE(cardinality(requested_line_slugs), 0) = 0 OR j.line_id IN (
      SELECT line.id FROM core.line line
      WHERE line.network_id = n.id AND line.slug = ANY(requested_line_slugs)
    ))
    AND (requested_following_station_id IS NULL OR EXISTS (
      SELECT 1 FROM core.journey_stop onward
      JOIN core.station onward_station ON onward_station.id = onward.station_id
      WHERE onward.service_date = t.service_date AND onward.journey_id = t.journey_id
        AND onward.stop_sequence > t.stop_sequence
        AND onward_station.network_id = n.id AND onward_station.public_id = requested_following_station_id
        AND onward.evidence_status NOT IN ('skipped', 'canceled')
    ))
    AND j.lifecycle_status = 'open' AND t.evidence_status NOT IN ('skipped', 'canceled', 'observed_presence')
    AND t.first_stopped_presence_at IS NULL
    AND (v.current_stop_sequence IS NULL OR v.current_stop_sequence < t.stop_sequence OR
      (v.current_stop_sequence = t.stop_sequence AND v.current_status IN ('INCOMING_AT', 'IN_TRANSIT_TO', 'UNKNOWN')))
    AND (v.state_key IS NOT NULL OR prediction.source = 'reported')
    AND NOT EXISTS (
      SELECT 1 FROM core.journey_stop passed
      WHERE passed.service_date = t.service_date AND passed.journey_id = t.journey_id
        AND passed.stop_sequence > t.stop_sequence AND passed.first_stopped_presence_at <= requested_at
    )
), ranked AS MATERIALIZED (
  SELECT c.*, c.estimated_at AS expected_at
  FROM candidates c
  WHERE COALESCE(c.estimated_at, c.scheduled_arrival_at) <= requested_at + interval '60 minutes'
    AND (c.estimated_at IS NOT NULL OR
      (c.state_key IS NOT NULL AND (c.scheduled_arrival_at >= requested_at - interval '5 minutes'
        OR c.current_stop_sequence = c.stop_sequence)))
  ORDER BY expected_at NULLS LAST, c.scheduled_arrival_at, c.service_date, c.journey_id, c.stop_sequence
  LIMIT greatest(0, least(COALESCE(row_limit, 10), 10))
)
SELECT
  COALESCE(r.state_key, 'journey-' || r.journey_id::text),
  COALESCE(r.vehicle_captured_at, r.target_captured_at),
  r.service_date, r.source_trip_id, r.vehicle_id, l.slug, l.public_code, l.name_es, l.name_en,
  r.current_stop_sequence, COALESCE(r.current_status, 'UNKNOWN'), to_timestamp(r.vehicle_timestamp),
  r.journey_id, pattern.public_id, COALESCE(r.direction, pattern.direction), trip.trip_headsign,
  cur.public_id, cur.slug_es, cur.slug_en, cur.name_es, cur.name_en,
  prev.public_id, prev.slug_es, prev.slug_en, prev.name_es, prev.name_en,
  nxt.public_id, nxt.slug_es, nxt.slug_en, nxt.name_es, nxt.name_en,
  orig.public_id, orig.slug_es, orig.slug_en, orig.name_es, orig.name_en,
  dest.public_id, dest.slug_es, dest.slug_en, dest.name_es, dest.name_en,
  last_station.public_id, last_station.slug_es, last_station.slug_en, last_station.name_es, last_station.name_en,
  last_stop.first_stopped_presence_at,
  r.delay_seconds, r.delay_source_at, r.scheduled_arrival_at, r.reported_arrival, r.expected_at,
  COALESCE(r.source, 'unavailable'), r.stop_sequence,
  NULL::text, COALESCE(following.stations, '[]'::jsonb), r.reported_platform_code
FROM ranked r
JOIN core.line l ON l.id = r.line_id
JOIN core.service_pattern pattern ON pattern.id = r.service_pattern_id
JOIN gtfs_static.trip trip ON trip.feed_version_id = r.feed_version_id AND trip.trip_id = r.source_trip_id
LEFT JOIN core.station cur ON cur.id = r.current_station_id
LEFT JOIN LATERAL (
  SELECT s.station_id FROM core.journey_stop s
  WHERE s.service_date = r.service_date AND s.journey_id = r.journey_id AND s.stop_sequence < r.current_stop_sequence
    AND s.evidence_status NOT IN ('skipped','canceled')
  ORDER BY s.stop_sequence DESC LIMIT 1
) previous_stop ON true
LEFT JOIN core.station prev ON prev.id = previous_stop.station_id
LEFT JOIN LATERAL (
  SELECT s.station_id FROM core.journey_stop s
  WHERE s.service_date = r.service_date AND s.journey_id = r.journey_id
    AND (s.stop_sequence > r.current_stop_sequence OR (s.stop_sequence = r.current_stop_sequence AND r.current_status <> 'STOPPED_AT'))
    AND s.evidence_status NOT IN ('skipped','canceled')
  ORDER BY s.stop_sequence LIMIT 1
) next_stop ON true
LEFT JOIN core.station nxt ON nxt.id = next_stop.station_id
LEFT JOIN LATERAL (
  SELECT s.station_id FROM core.journey_stop s
  WHERE s.service_date = r.service_date AND s.journey_id = r.journey_id AND s.evidence_status NOT IN ('skipped','canceled')
  ORDER BY s.stop_sequence LIMIT 1
) origin_stop ON true
LEFT JOIN core.station orig ON orig.id = origin_stop.station_id
LEFT JOIN LATERAL (
  SELECT s.station_id FROM core.journey_stop s
  WHERE s.service_date = r.service_date AND s.journey_id = r.journey_id AND s.evidence_status NOT IN ('skipped','canceled')
  ORDER BY s.stop_sequence DESC LIMIT 1
) destination_stop ON true
LEFT JOIN core.station dest ON dest.id = destination_stop.station_id
LEFT JOIN LATERAL (
  SELECT s.station_id, s.first_stopped_presence_at FROM core.journey_stop s
  WHERE s.service_date = r.service_date AND s.journey_id = r.journey_id AND s.stop_sequence < r.stop_sequence
    AND s.first_stopped_presence_at <= requested_at
  ORDER BY s.stop_sequence DESC LIMIT 1
) last_stop ON true
LEFT JOIN core.station last_station ON last_station.id = last_stop.station_id
LEFT JOIN LATERAL (
  SELECT jsonb_agg(jsonb_build_object('id', s.public_id, 'slug', jsonb_build_object('es', s.slug_es, 'en', s.slug_en),
    'name', jsonb_build_object('es', s.name_es, 'en', s.name_en)) ORDER BY call.stop_sequence) AS stations
  FROM core.journey_stop call JOIN core.station s ON s.id = call.station_id
  WHERE call.service_date = r.service_date AND call.journey_id = r.journey_id AND call.stop_sequence > r.stop_sequence
    AND call.evidence_status NOT IN ('skipped', 'canceled')
) following ON true
ORDER BY r.expected_at NULLS LAST, r.scheduled_arrival_at, r.service_date, r.journey_id, r.stop_sequence
$function$;

REVOKE ALL ON FUNCTION api.upcoming_station_arrivals_filtered(text,text,integer,timestamptz,text[],text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION api.upcoming_station_arrivals_filtered(text,text,integer,timestamptz,text[],text) TO atodotren_web_reader;

CREATE OR REPLACE FUNCTION api.upcoming_station_arrivals(
  requested_network_slug text,
  requested_station_id text,
  row_limit integer,
  requested_at timestamptz DEFAULT clock_timestamp()
)
RETURNS TABLE (
  state_key text, captured_at timestamptz, service_date date, source_trip_id text,
  vehicle_id text, line_slug text, public_code text, line_name_es text, line_name_en text,
  current_stop_sequence integer, current_status text, vehicle_source_at timestamptz,
  journey_id bigint, pattern_id text, direction smallint, headsign text,
  current_station_id text, current_station_slug_es text, current_station_slug_en text,
  current_station_name_es text, current_station_name_en text,
  previous_station_id text, previous_station_slug_es text, previous_station_slug_en text,
  previous_station_name_es text, previous_station_name_en text,
  next_station_id text, next_station_slug_es text, next_station_slug_en text,
  next_station_name_es text, next_station_name_en text,
  origin_station_id text, origin_station_slug_es text, origin_station_slug_en text,
  origin_station_name_es text, origin_station_name_en text,
  destination_station_id text, destination_station_slug_es text, destination_station_slug_en text,
  destination_station_name_es text, destination_station_name_en text,
  last_stopped_station_id text, last_stopped_station_slug_es text, last_stopped_station_slug_en text,
  last_stopped_station_name_es text, last_stopped_station_name_en text,
  previous_observed_presence_at timestamptz,
  latest_usable_delay integer, latest_delay_source_at timestamptz,
  station_scheduled_arrival_at timestamptz, station_reported_arrival_at timestamptz,
  station_expected_arrival_at timestamptz, arrival_source text, target_stop_sequence integer,
  platform_code text, following_stations jsonb, reported_platform_code text
)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, api
AS $wrapper$
  SELECT * FROM api.upcoming_station_arrivals_filtered(requested_network_slug, requested_station_id,
    row_limit, requested_at, NULL::text[], NULL::text)
$wrapper$;
