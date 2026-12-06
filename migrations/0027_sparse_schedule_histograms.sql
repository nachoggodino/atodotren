-- PostgreSQL's native TOAST compression does not activate for these short
-- tuples. Store zero bins as NULL in a 72-element array, which uses a bitmap
-- instead of 4 bytes per zero. Logical read views reconstruct every zero.
-- The explicit marker distinguishes preexisting arrays (including unusual
-- legacy NULLs or bounds) from the new representation. No existing row is
-- rewritten and no integrity hash or external read contract changes.
SET LOCAL ROLE atodotren_migration_admin;

CREATE OR REPLACE FUNCTION analytics.expand_schedule_histogram(input_values integer[])
RETURNS integer[]
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
SET search_path = pg_catalog
AS $function$
  SELECT array_agg(COALESCE(value,0) ORDER BY position)
  FROM unnest(input_values) WITH ORDINALITY AS bin(value,position)
$function$;
REVOKE ALL ON FUNCTION analytics.expand_schedule_histogram(integer[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION analytics.expand_schedule_histogram(integer[]) TO atodotren_ingest_writer, atodotren_backup_reader;

CREATE OR REPLACE FUNCTION analytics.compact_schedule_histogram()
RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog, analytics
AS $function$
BEGIN
  IF array_ndims(NEW.delay_histogram)=1
     AND array_lower(NEW.delay_histogram,1)=1
     AND array_length(NEW.delay_histogram,1)=72
     AND array_position(NEW.delay_histogram,NULL::integer) IS NULL THEN
    NEW.delay_histogram := (SELECT array_agg(NULLIF(value,0) ORDER BY position)
      FROM unnest(NEW.delay_histogram) WITH ORDINALITY AS bin(value,position));
    NEW.histogram_compact := true;
  END IF;
  RETURN NEW;
END
$function$;
REVOKE ALL ON FUNCTION analytics.compact_schedule_histogram() FROM PUBLIC;

ALTER TABLE analytics.daily_schedule_contribution RENAME TO daily_schedule_contribution_storage;
ALTER TABLE analytics.daily_schedule_contribution_storage ADD COLUMN histogram_compact boolean NOT NULL DEFAULT false;
ALTER TABLE analytics.monthly_schedule_classification RENAME TO monthly_schedule_classification_storage;
ALTER TABLE analytics.monthly_schedule_classification_storage ADD COLUMN histogram_compact boolean NOT NULL DEFAULT false;
ALTER TABLE analytics.monthly_schedule_classification_storage RESET (toast_tuple_target);

CREATE TRIGGER schedule_histogram_sparse_insert
BEFORE INSERT ON analytics.daily_schedule_contribution_storage
FOR EACH ROW EXECUTE FUNCTION analytics.compact_schedule_histogram();
CREATE TRIGGER schedule_histogram_sparse_insert
BEFORE INSERT ON analytics.monthly_schedule_classification_storage
FOR EACH ROW EXECUTE FUNCTION analytics.compact_schedule_histogram();

CREATE VIEW analytics.daily_schedule_contribution AS
SELECT id, service_date, family, weekday_class, network_id, feed_version_id, service_pattern_id, line_id, branch_id, direction, station_id, segment_id, scheduled_seconds, scheduled_opportunities, valid_delay_observations, punctual_count, early_count, zero_to_two_count, over_two_to_five_count, over_five_to_ten_count, over_ten_to_fifteen_count, over_fifteen_count, canceled_count, skipped_count, missing_evidence_count, pending_count, reported_only_count, observed_presence_count, discrepancy_count, signed_delay_sum, squared_delay_sum, minimum_delay_seconds, maximum_delay_seconds, histogram_version, CASE WHEN histogram_compact THEN analytics.expand_schedule_histogram(delay_histogram) ELSE delay_histogram END AS delay_histogram, source_coverage, aggregate_algorithm_version, service_day_seconds, civil_date, day_class, calendar_classification_version
FROM analytics.daily_schedule_contribution_storage;
CREATE VIEW analytics.monthly_schedule_classification AS
SELECT calendar_month, family, weekday_class, day_class, calendar_classification_version, network_id, feed_version_id, service_pattern_id, line_id, branch_id, direction, station_id, segment_id, scheduled_seconds, service_day_seconds, scheduled_opportunities, valid_delay_observations, punctual_count, early_count, zero_to_two_count, over_two_to_five_count, over_five_to_ten_count, over_ten_to_fifteen_count, over_fifteen_count, canceled_count, skipped_count, missing_evidence_count, pending_count, reported_only_count, observed_presence_count, discrepancy_count, signed_delay_sum, squared_delay_sum, minimum_delay_seconds, maximum_delay_seconds, histogram_version, CASE WHEN histogram_compact THEN analytics.expand_schedule_histogram(delay_histogram) ELSE delay_histogram END AS delay_histogram, source_coverage, aggregate_algorithm_version
FROM analytics.monthly_schedule_classification_storage;
GRANT SELECT ON analytics.daily_schedule_contribution, analytics.monthly_schedule_classification
  TO atodotren_ingest_writer, atodotren_backup_reader;

CREATE OR REPLACE FUNCTION analytics.ensure_schedule_contribution_month(target_date date)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, analytics
AS $function$
DECLARE
  month_start date := date_trunc('month',target_date)::date;
  month_end date := (month_start + interval '1 month')::date;
  child_name text := 'daily_schedule_contribution_' || to_char(month_start,'YYYYMM');
BEGIN
  IF target_date IS NULL OR NOT isfinite(target_date) THEN
    RAISE EXCEPTION 'A finite contribution service date is required';
  END IF;
  IF to_regclass(format('analytics.%I',child_name)) IS NOT NULL THEN RETURN; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('schedule-contribution-partition:' || month_start::text,0));
  IF to_regclass(format('analytics.%I',child_name)) IS NOT NULL THEN RETURN; END IF;
  EXECUTE format('CREATE TABLE analytics.%I PARTITION OF analytics.daily_schedule_contribution_storage FOR VALUES FROM (%L) TO (%L) WITH (toast_tuple_target=512)',
    child_name,month_start,month_end);
  EXECUTE format('GRANT SELECT ON analytics.%I TO atodotren_backup_reader',child_name);
END
$function$;

CREATE OR REPLACE FUNCTION analytics.reclaim_empty_schedule_month(target_month date)
RETURNS boolean
LANGUAGE plpgsql
SET search_path = pg_catalog, analytics, operations
AS $function$
DECLARE
  child_name text := 'daily_schedule_contribution_' || to_char(target_month,'YYYYMM');
  child_oid regclass := to_regclass(format('analytics.%I',child_name));
  has_rows boolean;
BEGIN
  IF target_month IS NULL OR target_month <> date_trunc('month',target_month)::date
    OR child_oid IS NULL OR NOT EXISTS (
      SELECT 1 FROM pg_inherits WHERE inhrelid=child_oid
        AND inhparent='analytics.daily_schedule_contribution_storage'::regclass
    ) OR NOT EXISTS (
      SELECT 1 FROM operations.month_seal WHERE calendar_month=target_month AND status='sealed'
    ) THEN RETURN false; END IF;
  BEGIN
    EXECUTE format('LOCK TABLE ONLY analytics.%I IN ACCESS EXCLUSIVE MODE NOWAIT',child_name);
  EXCEPTION WHEN lock_not_available THEN
    RETURN false;
  END;
  EXECUTE format('SELECT EXISTS (SELECT 1 FROM analytics.%I)',child_name) INTO has_rows;
  IF has_rows THEN RETURN false; END IF;
  EXECUTE format('TRUNCATE TABLE ONLY analytics.%I',child_name);
  RETURN true;
END
$function$;

CREATE OR REPLACE FUNCTION analytics.recompute_schedule_contribution(target_date date, algorithm_version text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, analytics, operations, core
AS $function$
DECLARE
  dirty_generation bigint;
  contribution_rows bigint;
  checksum_value text;
BEGIN
  SELECT generation INTO dirty_generation
  FROM analytics.dirty_scope
  WHERE service_date = target_date AND family = 'schedule'
  FOR UPDATE;
  IF dirty_generation IS NULL THEN
    RETURN jsonb_build_object('serviceDate', target_date, 'status', 'noop', 'contributionRows', 0);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM operations.service_day_finalization
    WHERE service_date = target_date AND aggregate_algorithm_version = algorithm_version AND status = 'verified'
  ) THEN
    RETURN jsonb_build_object('serviceDate', target_date, 'status', 'blocked', 'blocker', 'service_day_not_verified');
  END IF;
  IF EXISTS (
    SELECT 1 FROM operations.month_seal
    WHERE calendar_month = date_trunc('month', target_date)::date
      AND aggregate_algorithm_version = algorithm_version AND status = 'sealed'
  ) THEN
    RAISE EXCEPTION 'Sealed month requires a newer aggregate algorithm version for repair';
  END IF;

  PERFORM analytics.ensure_schedule_contribution_month(target_date);
  PERFORM pg_advisory_xact_lock(hashtextextended('aggregate:schedule:' || target_date::text, 0));
  DELETE FROM analytics.daily_schedule_contribution_storage
  WHERE service_date = target_date AND aggregate_algorithm_version = algorithm_version;

  INSERT INTO analytics.daily_schedule_contribution_storage (
    service_date, family, weekday_class, network_id, feed_version_id, service_pattern_id,
    line_id, branch_id, direction, station_id, segment_id, scheduled_seconds,
    scheduled_opportunities, valid_delay_observations, punctual_count, early_count, zero_to_two_count,
    over_two_to_five_count, over_five_to_ten_count, over_ten_to_fifteen_count, over_fifteen_count,
    canceled_count, skipped_count, missing_evidence_count, pending_count, reported_only_count,
    observed_presence_count, discrepancy_count, signed_delay_sum, squared_delay_sum,
    minimum_delay_seconds, maximum_delay_seconds, delay_histogram, source_coverage,
    aggregate_algorithm_version
  )
  SELECT target_date, 'stop', analytics.weekday_class(target_date), j.network_id, j.feed_version_id,
    j.service_pattern_id, j.line_id, j.branch_id, COALESCE(j.direction, pattern.direction), s.station_id, NULL,
    s.scheduled_arrival_seconds,
    count(*)::bigint,
    count(*) FILTER (WHERE s.evidence_status IN ('reported_only','observed_presence') AND s.selected_delay_seconds IS NOT NULL)::bigint,
    count(*) FILTER (WHERE s.evidence_status IN ('reported_only','observed_presence') AND s.selected_delay_seconds <= 120)::bigint,
    count(*) FILTER (WHERE s.evidence_status IN ('reported_only','observed_presence') AND s.selected_delay_seconds < 0)::bigint,
    count(*) FILTER (WHERE s.evidence_status IN ('reported_only','observed_presence') AND s.selected_delay_seconds BETWEEN 0 AND 120)::bigint,
    count(*) FILTER (WHERE s.evidence_status IN ('reported_only','observed_presence') AND s.selected_delay_seconds > 120 AND s.selected_delay_seconds <= 300)::bigint,
    count(*) FILTER (WHERE s.evidence_status IN ('reported_only','observed_presence') AND s.selected_delay_seconds > 300 AND s.selected_delay_seconds <= 600)::bigint,
    count(*) FILTER (WHERE s.evidence_status IN ('reported_only','observed_presence') AND s.selected_delay_seconds > 600 AND s.selected_delay_seconds <= 900)::bigint,
    count(*) FILTER (WHERE s.evidence_status IN ('reported_only','observed_presence') AND s.selected_delay_seconds > 900)::bigint,
    count(*) FILTER (WHERE s.evidence_status = 'canceled')::bigint,
    count(*) FILTER (WHERE s.evidence_status = 'skipped')::bigint,
    count(*) FILTER (WHERE s.evidence_status = 'missing_evidence')::bigint,
    count(*) FILTER (WHERE s.evidence_status = 'pending')::bigint,
    count(*) FILTER (WHERE s.evidence_status = 'reported_only')::bigint,
    count(*) FILTER (WHERE s.evidence_status = 'observed_presence')::bigint,
    count(*) FILTER (WHERE s.delay_discrepancy_seconds IS NOT NULL AND s.delay_discrepancy_seconds <> 0)::bigint,
    COALESCE(sum(s.selected_delay_seconds) FILTER (WHERE s.evidence_status IN ('reported_only','observed_presence')), 0)::bigint,
    COALESCE(sum(s.selected_delay_seconds::numeric * s.selected_delay_seconds::numeric)
      FILTER (WHERE s.evidence_status IN ('reported_only','observed_presence')), 0),
    min(s.selected_delay_seconds) FILTER (WHERE s.evidence_status IN ('reported_only','observed_presence')),
    max(s.selected_delay_seconds) FILTER (WHERE s.evidence_status IN ('reported_only','observed_presence')),
    analytics.histogram_30s(array_agg(s.selected_delay_seconds)
      FILTER (WHERE s.evidence_status IN ('reported_only','observed_presence') AND s.selected_delay_seconds IS NOT NULL)),
    (count(*) FILTER (WHERE s.evidence_status IN ('reported_only','observed_presence') AND s.selected_delay_seconds IS NOT NULL)::numeric / count(*)::numeric)::numeric(9,8),
    algorithm_version
  FROM core.journey AS j
  JOIN core.journey_stop AS s ON s.service_date = j.service_date AND s.journey_id = j.id
  JOIN core.service_pattern AS pattern ON pattern.id = j.service_pattern_id
  WHERE j.service_date = target_date
  GROUP BY j.network_id, j.feed_version_id, j.service_pattern_id, j.line_id, j.branch_id,
    COALESCE(j.direction, pattern.direction), s.station_id, s.scheduled_arrival_seconds;

  WITH journey_measure AS (
    SELECT j.*, COALESCE(j.direction, pattern.direction) AS aggregate_direction,
      final_stop.evidence_status AS final_status, final_stop.selected_delay_seconds AS delay_seconds,
      final_stop.delay_discrepancy_seconds AS discrepancy_seconds,
      j.lifecycle_status IN ('canceled','partially_canceled') AS journey_canceled
    FROM core.journey AS j
    JOIN core.service_pattern AS pattern ON pattern.id = j.service_pattern_id
    LEFT JOIN LATERAL (
      SELECT s.evidence_status, s.selected_delay_seconds, s.delay_discrepancy_seconds
      FROM core.journey_stop AS s WHERE s.service_date = j.service_date AND s.journey_id = j.id
      ORDER BY s.stop_sequence DESC LIMIT 1
    ) AS final_stop ON true
    WHERE j.service_date = target_date
  )
  INSERT INTO analytics.daily_schedule_contribution_storage (
    service_date, family, weekday_class, network_id, feed_version_id, service_pattern_id,
    line_id, branch_id, direction, station_id, segment_id, scheduled_seconds,
    scheduled_opportunities, valid_delay_observations, punctual_count, early_count, zero_to_two_count,
    over_two_to_five_count, over_five_to_ten_count, over_ten_to_fifteen_count, over_fifteen_count,
    canceled_count, skipped_count, missing_evidence_count, pending_count, reported_only_count,
    observed_presence_count, discrepancy_count, signed_delay_sum, squared_delay_sum,
    minimum_delay_seconds, maximum_delay_seconds, delay_histogram, source_coverage,
    aggregate_algorithm_version
  )
  SELECT target_date, 'journey', analytics.weekday_class(target_date), network_id, feed_version_id,
    service_pattern_id, line_id, branch_id, aggregate_direction, NULL, NULL, scheduled_start_seconds,
    count(*)::bigint,
    count(*) FILTER (WHERE NOT journey_canceled AND final_status IN ('reported_only','observed_presence') AND delay_seconds IS NOT NULL)::bigint,
    count(*) FILTER (WHERE NOT journey_canceled AND final_status IN ('reported_only','observed_presence') AND delay_seconds <= 120)::bigint,
    count(*) FILTER (WHERE NOT journey_canceled AND final_status IN ('reported_only','observed_presence') AND delay_seconds < 0)::bigint,
    count(*) FILTER (WHERE NOT journey_canceled AND final_status IN ('reported_only','observed_presence') AND delay_seconds BETWEEN 0 AND 120)::bigint,
    count(*) FILTER (WHERE NOT journey_canceled AND final_status IN ('reported_only','observed_presence') AND delay_seconds > 120 AND delay_seconds <= 300)::bigint,
    count(*) FILTER (WHERE NOT journey_canceled AND final_status IN ('reported_only','observed_presence') AND delay_seconds > 300 AND delay_seconds <= 600)::bigint,
    count(*) FILTER (WHERE NOT journey_canceled AND final_status IN ('reported_only','observed_presence') AND delay_seconds > 600 AND delay_seconds <= 900)::bigint,
    count(*) FILTER (WHERE NOT journey_canceled AND final_status IN ('reported_only','observed_presence') AND delay_seconds > 900)::bigint,
    count(*) FILTER (WHERE journey_canceled)::bigint,
    count(*) FILTER (WHERE NOT journey_canceled AND final_status = 'skipped')::bigint,
    count(*) FILTER (WHERE NOT journey_canceled AND final_status = 'missing_evidence')::bigint,
    count(*) FILTER (WHERE NOT journey_canceled AND (final_status = 'pending' OR final_status IS NULL))::bigint,
    count(*) FILTER (WHERE NOT journey_canceled AND final_status = 'reported_only')::bigint,
    count(*) FILTER (WHERE NOT journey_canceled AND final_status = 'observed_presence')::bigint,
    count(*) FILTER (WHERE discrepancy_seconds IS NOT NULL AND discrepancy_seconds <> 0)::bigint,
    COALESCE(sum(delay_seconds) FILTER (WHERE NOT journey_canceled AND final_status IN ('reported_only','observed_presence')), 0)::bigint,
    COALESCE(sum(delay_seconds::numeric * delay_seconds::numeric)
      FILTER (WHERE NOT journey_canceled AND final_status IN ('reported_only','observed_presence')), 0),
    min(delay_seconds) FILTER (WHERE NOT journey_canceled AND final_status IN ('reported_only','observed_presence')),
    max(delay_seconds) FILTER (WHERE NOT journey_canceled AND final_status IN ('reported_only','observed_presence')),
    analytics.histogram_30s(array_agg(delay_seconds)
      FILTER (WHERE NOT journey_canceled AND final_status IN ('reported_only','observed_presence') AND delay_seconds IS NOT NULL)),
    (count(*) FILTER (WHERE NOT journey_canceled AND final_status IN ('reported_only','observed_presence') AND delay_seconds IS NOT NULL)::numeric / count(*)::numeric)::numeric(9,8), algorithm_version
  FROM journey_measure
  GROUP BY network_id, feed_version_id, service_pattern_id, line_id, branch_id, aggregate_direction, scheduled_start_seconds;

  WITH ordered AS (
    SELECT j.network_id, j.feed_version_id, j.line_id, j.branch_id,
      COALESCE(j.direction, pattern.direction) AS aggregate_direction, j.service_pattern_id,
      s.journey_id, s.stop_sequence, s.station_id, s.scheduled_arrival_seconds,
      s.evidence_status, s.selected_delay_seconds, s.delay_discrepancy_seconds,
      row_number() OVER (PARTITION BY s.journey_id ORDER BY s.stop_sequence) - 1 AS segment_order,
      lead(s.station_id) OVER (PARTITION BY s.journey_id ORDER BY s.stop_sequence) AS downstream_station_id,
      lead(s.evidence_status) OVER (PARTITION BY s.journey_id ORDER BY s.stop_sequence) AS downstream_status,
      lead(s.selected_delay_seconds) OVER (PARTITION BY s.journey_id ORDER BY s.stop_sequence) AS downstream_delay,
      lead(s.delay_discrepancy_seconds) OVER (PARTITION BY s.journey_id ORDER BY s.stop_sequence) AS downstream_discrepancy
    FROM core.journey AS j
    JOIN core.journey_stop AS s ON s.service_date = j.service_date AND s.journey_id = j.id
    JOIN core.service_pattern AS pattern ON pattern.id = j.service_pattern_id
    WHERE j.service_date = target_date
  ), segment_measure AS (
    SELECT ordered.*, segment.id AS segment_id,
      CASE WHEN ordered.evidence_status IN ('reported_only','observed_presence')
             AND ordered.downstream_status IN ('reported_only','observed_presence')
             AND ordered.selected_delay_seconds IS NOT NULL AND ordered.downstream_delay IS NOT NULL
        THEN ordered.downstream_delay - ordered.selected_delay_seconds END AS delay_change,
      CASE
        WHEN ordered.evidence_status = 'canceled' OR ordered.downstream_status = 'canceled' THEN 'canceled'
        WHEN ordered.evidence_status = 'skipped' OR ordered.downstream_status = 'skipped' THEN 'skipped'
        WHEN ordered.evidence_status = 'missing_evidence' OR ordered.downstream_status = 'missing_evidence' THEN 'missing_evidence'
        WHEN ordered.evidence_status = 'pending' OR ordered.downstream_status = 'pending' THEN 'pending'
        WHEN ordered.downstream_status = 'observed_presence' THEN 'observed_presence'
        ELSE 'reported_only' END AS aggregate_status
    FROM ordered
    JOIN core.segment AS segment
      ON segment.service_pattern_id = ordered.service_pattern_id
     AND segment.segment_order = ordered.segment_order
     AND segment.from_station_id = ordered.station_id
     AND segment.to_station_id = ordered.downstream_station_id
    WHERE ordered.downstream_station_id IS NOT NULL
  )
  INSERT INTO analytics.daily_schedule_contribution_storage (
    service_date, family, weekday_class, network_id, feed_version_id, service_pattern_id,
    line_id, branch_id, direction, station_id, segment_id, scheduled_seconds,
    scheduled_opportunities, valid_delay_observations, punctual_count, early_count, zero_to_two_count,
    over_two_to_five_count, over_five_to_ten_count, over_ten_to_fifteen_count, over_fifteen_count,
    canceled_count, skipped_count, missing_evidence_count, pending_count, reported_only_count,
    observed_presence_count, discrepancy_count, signed_delay_sum, squared_delay_sum,
    minimum_delay_seconds, maximum_delay_seconds, delay_histogram, source_coverage,
    aggregate_algorithm_version
  )
  SELECT target_date, 'segment', analytics.weekday_class(target_date), network_id, feed_version_id,
    service_pattern_id, line_id, branch_id, aggregate_direction, NULL, segment_id, scheduled_arrival_seconds,
    count(*)::bigint, count(delay_change)::bigint,
    count(*) FILTER (WHERE delay_change <= 120)::bigint, count(*) FILTER (WHERE delay_change < 0)::bigint,
    count(*) FILTER (WHERE delay_change BETWEEN 0 AND 120)::bigint,
    count(*) FILTER (WHERE delay_change > 120 AND delay_change <= 300)::bigint,
    count(*) FILTER (WHERE delay_change > 300 AND delay_change <= 600)::bigint,
    count(*) FILTER (WHERE delay_change > 600 AND delay_change <= 900)::bigint,
    count(*) FILTER (WHERE delay_change > 900)::bigint,
    count(*) FILTER (WHERE aggregate_status = 'canceled')::bigint,
    count(*) FILTER (WHERE aggregate_status = 'skipped')::bigint,
    count(*) FILTER (WHERE aggregate_status = 'missing_evidence')::bigint,
    count(*) FILTER (WHERE aggregate_status = 'pending')::bigint,
    count(*) FILTER (WHERE aggregate_status = 'reported_only' AND delay_change IS NOT NULL)::bigint,
    count(*) FILTER (WHERE aggregate_status = 'observed_presence' AND delay_change IS NOT NULL)::bigint,
    count(*) FILTER (WHERE COALESCE(delay_discrepancy_seconds, 0) <> 0 OR COALESCE(downstream_discrepancy, 0) <> 0)::bigint,
    COALESCE(sum(delay_change), 0)::bigint, COALESCE(sum(delay_change::numeric * delay_change::numeric), 0),
    min(delay_change), max(delay_change), analytics.histogram_30s(array_agg(delay_change) FILTER (WHERE delay_change IS NOT NULL)),
    (count(delay_change)::numeric / count(*)::numeric)::numeric(9,8), algorithm_version
  FROM segment_measure
  GROUP BY network_id, feed_version_id, service_pattern_id, line_id, branch_id,
    aggregate_direction, segment_id, scheduled_arrival_seconds;

  SELECT count(*) INTO contribution_rows FROM analytics.daily_schedule_contribution
  WHERE service_date = target_date AND aggregate_algorithm_version = algorithm_version;
  checksum_value := analytics.schedule_contribution_checksum(target_date, algorithm_version);
  DELETE FROM analytics.dirty_scope
  WHERE service_date = target_date AND family = 'schedule' AND generation = dirty_generation;
  RETURN jsonb_build_object(
    'serviceDate', target_date, 'status', 'succeeded', 'contributionRows', contribution_rows,
    'checksum', checksum_value
  );
END
$function$;

CREATE OR REPLACE FUNCTION analytics.mark_dirty(p_target_date date, dirty_reason text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, analytics, operations
AS $function$
BEGIN
  IF p_target_date IS NULL OR dirty_reason IS NULL OR length(btrim(dirty_reason)) NOT BETWEEN 1 AND 120 THEN
    RAISE EXCEPTION 'Dirty aggregation scope requires a service date and bounded reason';
  END IF;
  INSERT INTO analytics.dirty_scope (service_date, family, reason)
  VALUES (p_target_date, 'daily', dirty_reason), (p_target_date, 'schedule', dirty_reason)
  ON CONFLICT (service_date, family) DO UPDATE SET
    dirty_since = LEAST(analytics.dirty_scope.dirty_since, EXCLUDED.dirty_since),
    generation = analytics.dirty_scope.generation + 1,
    reason = EXCLUDED.reason;

  UPDATE operations.retention_ledger AS ledger
  SET revoked_at = clock_timestamp()
  WHERE ledger.family = 'canonical_detail'
    AND ledger.target_date = p_target_date
    AND ledger.applied_at IS NULL AND ledger.revoked_at IS NULL;

  -- Open-month schedule contributions are replaceable. If this aggregate version
  -- has already sealed the calendar month, preserve its verification and monthly
  -- rows; a repair must then use a newer aggregate algorithm version.
  DELETE FROM analytics.daily_schedule_contribution_storage AS contribution
  USING operations.service_day_finalization AS finalization
  WHERE contribution.service_date = p_target_date
    AND finalization.service_date = contribution.service_date
    AND finalization.aggregate_algorithm_version = contribution.aggregate_algorithm_version
    AND NOT EXISTS (
      SELECT 1 FROM operations.month_seal AS seal
      WHERE seal.calendar_month = date_trunc('month', contribution.service_date)::date
        AND seal.aggregate_algorithm_version = contribution.aggregate_algorithm_version
        AND seal.status = 'sealed'
    );

  DELETE FROM operations.service_day_finalization AS finalization
  WHERE finalization.service_date = p_target_date
    AND NOT EXISTS (
      SELECT 1 FROM operations.month_seal AS seal
      WHERE seal.calendar_month = date_trunc('month', finalization.service_date)::date
        AND seal.aggregate_algorithm_version = finalization.aggregate_algorithm_version
        AND seal.status = 'sealed'
    );
END
$function$;

CREATE OR REPLACE FUNCTION operations.seal_month_from_verified_contributions(
  target_month date,
  algorithm_version text,
  checked_at timestamptz,
  grace_hours integer
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, analytics, operations, core
AS $function$
DECLARE
  normalized_month date := date_trunc('month', target_month)::date;
  existing operations.month_seal%ROWTYPE;
  source_days integer;
  verified_days integer;
  contribution_rows bigint;
  monthly_rows bigint;
  contribution_opportunities bigint;
  monthly_opportunities bigint;
  checksum_value text;
  verification_id_value bigint;
  blockers text[] := ARRAY[]::text[];
BEGIN
  IF target_month <> normalized_month THEN
    RAISE EXCEPTION 'Month sealing requires the first day of a calendar month';
  END IF;
  IF grace_hours < 0 OR grace_hours > 168 THEN
    RAISE EXCEPTION 'Month sealing grace must be from 0 through 168 hours';
  END IF;
  IF NOT pg_try_advisory_xact_lock(hashtextextended('seal-month:' || target_month::text, 0)) THEN
    RETURN jsonb_build_object('month', target_month, 'status', 'locked', 'blockers', jsonb_build_array('advisory_lock_busy'));
  END IF;
  SELECT * INTO existing FROM operations.month_seal
  WHERE calendar_month = target_month AND aggregate_algorithm_version = algorithm_version;
  IF FOUND AND existing.status = 'sealed' THEN
    RETURN jsonb_build_object(
      'month', target_month, 'status', 'already_sealed', 'serviceDays', existing.service_day_count,
      'contributionRows', existing.contribution_row_count, 'monthlyRows', existing.monthly_row_count,
      'checksum', existing.aggregate_checksum
    );
  END IF;
  IF target_month + interval '1 month' + make_interval(hours => grace_hours) > checked_at THEN
    blockers := array_append(blockers, 'month_sealing_grace_not_elapsed');
  END IF;

  SELECT count(DISTINCT service_date)::integer INTO source_days
  FROM core.journey
  WHERE service_date >= target_month AND service_date < target_month + interval '1 month';
  SELECT count(*)::integer INTO verified_days
  FROM operations.service_day_finalization
  WHERE service_date >= target_month AND service_date < target_month + interval '1 month'
    AND aggregate_algorithm_version = algorithm_version AND status = 'verified';
  IF source_days <> verified_days THEN blockers := array_append(blockers, 'not_all_service_days_verified'); END IF;
  IF EXISTS (
    SELECT 1 FROM analytics.dirty_scope
    WHERE service_date >= target_month AND service_date < target_month + interval '1 month'
  ) THEN blockers := array_append(blockers, 'month_contains_dirty_scope'); END IF;

  SELECT count(*), COALESCE(sum(scheduled_opportunities), 0)
  INTO contribution_rows, contribution_opportunities
  FROM analytics.daily_schedule_contribution
  WHERE service_date >= target_month AND service_date < target_month + interval '1 month'
    AND aggregate_algorithm_version = algorithm_version;
  IF source_days > 0 AND contribution_rows = 0 THEN blockers := array_append(blockers, 'daily_schedule_contributions_missing'); END IF;

  IF cardinality(blockers) > 0 THEN
    INSERT INTO operations.verification_result (
      scope_kind, calendar_month, aggregate_algorithm_version, passed,
      source_row_count, aggregate_row_count, details
    ) VALUES (
      'month', target_month, algorithm_version, false, contribution_rows, 0,
      jsonb_build_object('blockers', blockers, 'sourceDays', source_days, 'verifiedDays', verified_days)
    ) RETURNING id INTO verification_id_value;
    RETURN jsonb_build_object(
      'month', target_month, 'status', 'blocked', 'serviceDays', source_days,
      'contributionRows', contribution_rows, 'blockers', to_jsonb(blockers)
    );
  END IF;

  DELETE FROM analytics.monthly_stop_schedule
  WHERE calendar_month = target_month AND aggregate_algorithm_version = algorithm_version;
  DELETE FROM analytics.monthly_segment_schedule
  WHERE calendar_month = target_month AND aggregate_algorithm_version = algorithm_version;
  DELETE FROM analytics.monthly_journey_schedule
  WHERE calendar_month = target_month AND aggregate_algorithm_version = algorithm_version;

  INSERT INTO analytics.monthly_stop_schedule (
    calendar_month, weekday_class, network_id, feed_version_id, service_pattern_id, line_id, branch_id,
    direction, station_id, scheduled_arrival_seconds, scheduled_opportunities, valid_delay_observations,
    punctual_count, early_count, zero_to_two_count, over_two_to_five_count, over_five_to_ten_count,
    over_ten_to_fifteen_count, over_fifteen_count, canceled_count, skipped_count, missing_evidence_count,
    pending_count, reported_only_count, observed_presence_count, discrepancy_count, signed_delay_sum,
    squared_delay_sum, minimum_delay_seconds, maximum_delay_seconds, histogram_version, delay_histogram,
    source_coverage, aggregate_algorithm_version
  )
  SELECT target_month, weekday_class, network_id, feed_version_id, service_pattern_id, line_id, branch_id,
    direction, station_id, scheduled_seconds,
    sum(scheduled_opportunities), sum(valid_delay_observations), sum(punctual_count), sum(early_count),
    sum(zero_to_two_count), sum(over_two_to_five_count), sum(over_five_to_ten_count),
    sum(over_ten_to_fifteen_count), sum(over_fifteen_count), sum(canceled_count), sum(skipped_count),
    sum(missing_evidence_count), sum(pending_count), sum(reported_only_count), sum(observed_presence_count),
    sum(discrepancy_count), sum(signed_delay_sum), sum(squared_delay_sum), min(minimum_delay_seconds),
    max(maximum_delay_seconds), 'h30-v1', analytics.histogram_sum(delay_histogram),
    CASE WHEN sum(scheduled_opportunities) = 0 THEN 0
      ELSE (sum(valid_delay_observations)::numeric / sum(scheduled_opportunities)::numeric)::numeric(9,8) END,
    algorithm_version
  FROM analytics.daily_schedule_contribution
  WHERE service_date >= target_month AND service_date < target_month + interval '1 month'
    AND aggregate_algorithm_version = algorithm_version AND family = 'stop'
  GROUP BY weekday_class, network_id, feed_version_id, service_pattern_id, line_id, branch_id,
    direction, station_id, scheduled_seconds;

  INSERT INTO analytics.monthly_segment_schedule (
    calendar_month, weekday_class, network_id, feed_version_id, service_pattern_id, line_id, branch_id,
    direction, segment_id, upstream_scheduled_seconds, scheduled_opportunities, valid_delay_observations,
    punctual_count, early_count, zero_to_two_count, over_two_to_five_count, over_five_to_ten_count,
    over_ten_to_fifteen_count, over_fifteen_count, canceled_count, skipped_count, missing_evidence_count,
    pending_count, reported_only_count, observed_presence_count, discrepancy_count, signed_delay_sum,
    squared_delay_sum, minimum_delay_seconds, maximum_delay_seconds, histogram_version, delay_histogram,
    source_coverage, aggregate_algorithm_version
  )
  SELECT target_month, weekday_class, network_id, feed_version_id, service_pattern_id, line_id, branch_id,
    direction, segment_id, scheduled_seconds,
    sum(scheduled_opportunities), sum(valid_delay_observations), sum(punctual_count), sum(early_count),
    sum(zero_to_two_count), sum(over_two_to_five_count), sum(over_five_to_ten_count),
    sum(over_ten_to_fifteen_count), sum(over_fifteen_count), sum(canceled_count), sum(skipped_count),
    sum(missing_evidence_count), sum(pending_count), sum(reported_only_count), sum(observed_presence_count),
    sum(discrepancy_count), sum(signed_delay_sum), sum(squared_delay_sum), min(minimum_delay_seconds),
    max(maximum_delay_seconds), 'h30-v1', analytics.histogram_sum(delay_histogram),
    CASE WHEN sum(scheduled_opportunities) = 0 THEN 0
      ELSE (sum(valid_delay_observations)::numeric / sum(scheduled_opportunities)::numeric)::numeric(9,8) END,
    algorithm_version
  FROM analytics.daily_schedule_contribution
  WHERE service_date >= target_month AND service_date < target_month + interval '1 month'
    AND aggregate_algorithm_version = algorithm_version AND family = 'segment'
  GROUP BY weekday_class, network_id, feed_version_id, service_pattern_id, line_id, branch_id,
    direction, segment_id, scheduled_seconds;

  INSERT INTO analytics.monthly_journey_schedule (
    calendar_month, weekday_class, network_id, feed_version_id, service_pattern_id, line_id, branch_id,
    direction, scheduled_start_seconds, scheduled_opportunities, valid_delay_observations,
    punctual_count, early_count, zero_to_two_count, over_two_to_five_count, over_five_to_ten_count,
    over_ten_to_fifteen_count, over_fifteen_count, canceled_count, skipped_count, missing_evidence_count,
    pending_count, reported_only_count, observed_presence_count, discrepancy_count, signed_delay_sum,
    squared_delay_sum, minimum_delay_seconds, maximum_delay_seconds, histogram_version, delay_histogram,
    source_coverage, aggregate_algorithm_version
  )
  SELECT target_month, weekday_class, network_id, feed_version_id, service_pattern_id, line_id, branch_id,
    direction, scheduled_seconds,
    sum(scheduled_opportunities), sum(valid_delay_observations), sum(punctual_count), sum(early_count),
    sum(zero_to_two_count), sum(over_two_to_five_count), sum(over_five_to_ten_count),
    sum(over_ten_to_fifteen_count), sum(over_fifteen_count), sum(canceled_count), sum(skipped_count),
    sum(missing_evidence_count), sum(pending_count), sum(reported_only_count), sum(observed_presence_count),
    sum(discrepancy_count), sum(signed_delay_sum), sum(squared_delay_sum), min(minimum_delay_seconds),
    max(maximum_delay_seconds), 'h30-v1', analytics.histogram_sum(delay_histogram),
    CASE WHEN sum(scheduled_opportunities) = 0 THEN 0
      ELSE (sum(valid_delay_observations)::numeric / sum(scheduled_opportunities)::numeric)::numeric(9,8) END,
    algorithm_version
  FROM analytics.daily_schedule_contribution
  WHERE service_date >= target_month AND service_date < target_month + interval '1 month'
    AND aggregate_algorithm_version = algorithm_version AND family = 'journey'
  GROUP BY weekday_class, network_id, feed_version_id, service_pattern_id, line_id, branch_id,
    direction, scheduled_seconds;

  SELECT
    (SELECT count(*) FROM analytics.monthly_stop_schedule WHERE calendar_month = target_month AND aggregate_algorithm_version = algorithm_version) +
    (SELECT count(*) FROM analytics.monthly_segment_schedule WHERE calendar_month = target_month AND aggregate_algorithm_version = algorithm_version) +
    (SELECT count(*) FROM analytics.monthly_journey_schedule WHERE calendar_month = target_month AND aggregate_algorithm_version = algorithm_version)
  INTO monthly_rows;
  SELECT
    COALESCE((SELECT sum(scheduled_opportunities) FROM analytics.monthly_stop_schedule WHERE calendar_month = target_month AND aggregate_algorithm_version = algorithm_version), 0) +
    COALESCE((SELECT sum(scheduled_opportunities) FROM analytics.monthly_segment_schedule WHERE calendar_month = target_month AND aggregate_algorithm_version = algorithm_version), 0) +
    COALESCE((SELECT sum(scheduled_opportunities) FROM analytics.monthly_journey_schedule WHERE calendar_month = target_month AND aggregate_algorithm_version = algorithm_version), 0)
  INTO monthly_opportunities;
  IF monthly_opportunities <> contribution_opportunities THEN
    RAISE EXCEPTION 'Monthly scheduled opportunity verification failed';
  END IF;
  checksum_value := analytics.monthly_checksum(target_month, algorithm_version);

  INSERT INTO operations.verification_result (
    scope_kind, calendar_month, aggregate_algorithm_version, passed,
    source_row_count, aggregate_row_count, aggregate_checksum, details
  ) VALUES (
    'month', target_month, algorithm_version, true, contribution_rows, monthly_rows, checksum_value,
    jsonb_build_object('sourceDays', source_days, 'scheduledOpportunities', monthly_opportunities)
  ) RETURNING id INTO verification_id_value;
  INSERT INTO operations.month_seal (
    calendar_month, aggregate_algorithm_version, status, verification_id, service_day_count,
    contribution_row_count, monthly_row_count, aggregate_checksum, sealed_at
  ) VALUES (
    target_month, algorithm_version, 'sealed', verification_id_value, source_days,
    contribution_rows, monthly_rows, checksum_value, checked_at
  );
  DELETE FROM analytics.daily_schedule_contribution_storage
  WHERE service_date >= target_month AND service_date < target_month + interval '1 month'
    AND aggregate_algorithm_version = algorithm_version;

  RETURN jsonb_build_object(
    'month', target_month, 'status', 'sealed', 'serviceDays', source_days,
    'contributionRows', contribution_rows, 'monthlyRows', monthly_rows, 'checksum', checksum_value
  );
END
$function$;

CREATE OR REPLACE FUNCTION analytics.compact_sealed_schedule_classification()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, analytics
AS $function$
DECLARE
  sealing_month date;
  sealing_algorithm text;
BEGIN
  sealing_month := NULLIF(current_setting('atodotren.sealing_month', true), '')::date;
  sealing_algorithm := NULLIF(current_setting('atodotren.sealing_algorithm', true), '');
  IF sealing_month IS NULL OR sealing_algorithm IS NULL THEN RETURN NULL; END IF;
  INSERT INTO analytics.monthly_schedule_classification_storage (
    calendar_month, family, weekday_class, day_class, calendar_classification_version,
    network_id, feed_version_id, service_pattern_id, line_id, branch_id, direction,
    station_id, segment_id, scheduled_seconds, service_day_seconds,
    scheduled_opportunities, valid_delay_observations, punctual_count, early_count,
    zero_to_two_count, over_two_to_five_count, over_five_to_ten_count,
    over_ten_to_fifteen_count, over_fifteen_count, canceled_count, skipped_count,
    missing_evidence_count, pending_count, reported_only_count, observed_presence_count,
    discrepancy_count, signed_delay_sum, squared_delay_sum, minimum_delay_seconds,
    maximum_delay_seconds, histogram_version, delay_histogram, source_coverage,
    aggregate_algorithm_version
  )
  SELECT sealing_month, family, weekday_class, day_class, calendar_classification_version,
    network_id, feed_version_id, service_pattern_id, line_id, branch_id, direction,
    station_id, segment_id, scheduled_seconds, service_day_seconds,
    sum(scheduled_opportunities), sum(valid_delay_observations), sum(punctual_count), sum(early_count),
    sum(zero_to_two_count), sum(over_two_to_five_count), sum(over_five_to_ten_count),
    sum(over_ten_to_fifteen_count), sum(over_fifteen_count), sum(canceled_count), sum(skipped_count),
    sum(missing_evidence_count), sum(pending_count), sum(reported_only_count), sum(observed_presence_count),
    sum(discrepancy_count), sum(signed_delay_sum), sum(squared_delay_sum), min(minimum_delay_seconds),
    max(maximum_delay_seconds), 'h30-v1', analytics.histogram_sum(delay_histogram),
    CASE WHEN sum(scheduled_opportunities) = 0 THEN 0
      ELSE (sum(valid_delay_observations)::numeric / sum(scheduled_opportunities)::numeric)::numeric(9,8) END,
    aggregate_algorithm_version
  FROM deleted_schedule_contribution
  WHERE aggregate_algorithm_version = sealing_algorithm
  GROUP BY family, weekday_class, day_class, calendar_classification_version,
    network_id, feed_version_id, service_pattern_id, line_id, branch_id, direction,
    station_id, segment_id, scheduled_seconds, service_day_seconds, aggregate_algorithm_version;
  RETURN NULL;
END
$function$;
