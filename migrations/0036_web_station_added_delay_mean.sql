-- Shared live station-added delay: signed changes across consecutive usable stops.
-- Reported arrivals may count without physical presence, but future arrivals do not.
SET LOCAL ROLE atodotren_migration_admin;

CREATE FUNCTION api.station_added_delay_day(
  requested_service_date date,
  requested_at timestamptz
)
RETURNS TABLE (
  station_id text,
  sample bigint,
  delay_sum bigint
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, core
AS $function$
DECLARE
  madrid_today date := (requested_at AT TIME ZONE 'Europe/Madrid')::date;
BEGIN
  IF requested_at IS NULL OR requested_service_date IS NULL
    OR requested_service_date < madrid_today - 30 OR requested_service_date > madrid_today
  THEN
    RAISE EXCEPTION 'Requested station metric date is outside the 30-day detailed-data window';
  END IF;

  RETURN QUERY
  WITH calls AS (
    SELECT s.journey_id, s.stop_sequence, s.station_id, s.selected_delay_seconds,
      (s.evidence_status IN ('reported_only', 'observed_presence')
        AND s.selected_delay_seconds IS NOT NULL
        AND s.evidence_selected_captured_at <= requested_at
        AND (s.first_stopped_presence_at <= requested_at
          OR coalesce(s.renfe_arrival_at,
            s.scheduled_arrival_at + s.selected_delay_seconds * interval '1 second') <= requested_at)) AS usable
    FROM core.journey_stop AS s
    JOIN core.journey AS j ON j.service_date = s.service_date AND j.id = s.journey_id
    JOIN core.network AS n ON n.id = j.network_id
    WHERE s.service_date = requested_service_date AND j.service_date = requested_service_date
      AND n.slug = 'madrid'
  ), pairs AS (
    -- Compute adjacency before filtering; never bridge over a missing or canceled stop.
    SELECT calls.*,
      lag(calls.usable) OVER w AS previous_usable,
      lag(calls.selected_delay_seconds) OVER w AS previous_delay
    FROM calls
    WINDOW w AS (PARTITION BY calls.journey_id ORDER BY calls.stop_sequence)
  )
  SELECT st.public_id, count(*)::bigint,
    sum(p.selected_delay_seconds::bigint - p.previous_delay::bigint)::bigint
  FROM pairs AS p
  JOIN core.station AS st ON st.id = p.station_id
  WHERE p.usable AND p.previous_usable
  GROUP BY st.public_id;
END
$function$;

REVOKE ALL ON FUNCTION api.station_added_delay_day(date, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION api.station_added_delay_day(date, timestamptz) TO atodotren_web_reader;
