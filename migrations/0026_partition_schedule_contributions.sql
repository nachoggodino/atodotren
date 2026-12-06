-- Keep the same columns, values and logical uniqueness; reclaim sealed
-- months without rewriting unrelated months or changing histogram/checksum
-- semantics. Upgrade is transactional and deliberately does not CASCADE.
SET LOCAL ROLE atodotren_migration_admin;

LOCK TABLE analytics.daily_schedule_contribution IN ACCESS EXCLUSIVE MODE;
ALTER TABLE analytics.daily_schedule_contribution RENAME TO daily_schedule_contribution_unpartitioned;
CREATE TABLE analytics.daily_schedule_contribution (
  LIKE analytics.daily_schedule_contribution_unpartitioned INCLUDING ALL EXCLUDING INDEXES
) PARTITION BY RANGE (service_date);
ALTER TABLE analytics.daily_schedule_contribution
  ADD PRIMARY KEY (service_date,id),
  ADD UNIQUE NULLS NOT DISTINCT (
    service_date, family, weekday_class, network_id, feed_version_id, service_pattern_id,
    line_id, branch_id, direction, station_id, segment_id, scheduled_seconds, aggregate_algorithm_version
  ),
  ADD FOREIGN KEY (network_id) REFERENCES core.network(id),
  ADD FOREIGN KEY (feed_version_id) REFERENCES gtfs_static.feed_version(id),
  ADD FOREIGN KEY (service_pattern_id) REFERENCES core.service_pattern(id),
  ADD FOREIGN KEY (line_id) REFERENCES core.line(id),
  ADD FOREIGN KEY (branch_id) REFERENCES core.branch(id),
  ADD FOREIGN KEY (station_id) REFERENCES core.station(id),
  ADD FOREIGN KEY (segment_id) REFERENCES core.segment(id);
CREATE INDEX daily_schedule_contribution_partition_month_idx
  ON analytics.daily_schedule_contribution (aggregate_algorithm_version, service_date);
GRANT SELECT ON analytics.daily_schedule_contribution TO atodotren_ingest_writer, atodotren_backup_reader;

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
  EXECUTE format('CREATE TABLE analytics.%I PARTITION OF analytics.daily_schedule_contribution FOR VALUES FROM (%L) TO (%L) WITH (toast_tuple_target=512)',
    child_name,month_start,month_end);
  EXECUTE format('GRANT SELECT ON analytics.%I TO atodotren_backup_reader',child_name);
END
$function$;
REVOKE ALL ON FUNCTION analytics.ensure_schedule_contribution_month(date) FROM PUBLIC;

-- Copy before installing the classifier trigger, preserving IDs and already
-- classified civil-time values rather than recalculating existing facts.
DO $migration$
DECLARE
  item record;
  old_count bigint;
  new_count bigint;
  old_last bigint;
  old_called boolean;
  old_sequence regclass;
  new_sequence regclass;
BEGIN
  FOR item IN SELECT DISTINCT date_trunc('month',service_date)::date AS month
    FROM analytics.daily_schedule_contribution_unpartitioned ORDER BY 1
  LOOP
    PERFORM analytics.ensure_schedule_contribution_month(item.month);
  END LOOP;
  SELECT count(*) INTO old_count FROM analytics.daily_schedule_contribution_unpartitioned;
  INSERT INTO analytics.daily_schedule_contribution OVERRIDING SYSTEM VALUE
    SELECT * FROM analytics.daily_schedule_contribution_unpartitioned;
  GET DIAGNOSTICS new_count = ROW_COUNT;
  IF old_count <> new_count THEN RAISE EXCEPTION 'Contribution migration row count mismatch'; END IF;
  old_sequence := pg_get_serial_sequence('analytics.daily_schedule_contribution_unpartitioned','id')::regclass;
  new_sequence := pg_get_serial_sequence('analytics.daily_schedule_contribution','id')::regclass;
  EXECUTE format('SELECT last_value,is_called FROM %s',old_sequence) INTO old_last,old_called;
  PERFORM setval(new_sequence,old_last,old_called);
END
$migration$;

CREATE TRIGGER daily_schedule_civil_identity
BEFORE INSERT ON analytics.daily_schedule_contribution
FOR EACH ROW EXECUTE FUNCTION analytics.classify_schedule_contribution();

CREATE TRIGGER compact_classification_on_successful_seal
AFTER DELETE ON analytics.daily_schedule_contribution
REFERENCING OLD TABLE AS deleted_schedule_contribution
FOR EACH STATEMENT EXECUTE FUNCTION analytics.compact_sealed_schedule_classification();

DROP TABLE analytics.daily_schedule_contribution_unpartitioned;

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
  DELETE FROM analytics.daily_schedule_contribution
  WHERE service_date = target_date AND aggregate_algorithm_version = algorithm_version;

  INSERT INTO analytics.daily_schedule_contribution (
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
  INSERT INTO analytics.daily_schedule_contribution (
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
  INSERT INTO analytics.daily_schedule_contribution (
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

-- Reclaim only a genuinely empty child of the contribution parent.
-- NOWAIT avoids delaying successful sealing for unrelated readers; an
-- already-sealed explicit retry can reclaim later. Never truncate another
-- algorithm version's contributions. Retain the empty partition for repairs.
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
        AND inhparent='analytics.daily_schedule_contribution'::regclass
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
REVOKE ALL ON FUNCTION analytics.reclaim_empty_schedule_month(date) FROM PUBLIC;

CREATE OR REPLACE FUNCTION operations.seal_month(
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
  month_end date := (target_month + interval '1 month - 1 day')::date;
  expected_days integer;
  verified_days integer;
  blockers text[] := ARRAY[]::text[];
  verification_id_value bigint;
  incomplete_days integer;
  seal_result jsonb;
BEGIN
  IF EXISTS (
    SELECT 1 FROM operations.month_seal
    WHERE calendar_month = target_month
      AND aggregate_algorithm_version = algorithm_version
      AND status = 'sealed'
  ) THEN
    seal_result := operations.seal_month_from_verified_contributions(
      target_month, algorithm_version, checked_at, grace_hours
    );
    IF seal_result->>'status' = 'already_sealed' THEN
      PERFORM analytics.reclaim_empty_schedule_month(target_month);
    END IF;
    RETURN seal_result;
  END IF;
  IF target_month + interval '1 month' + make_interval(hours => grace_hours) > checked_at THEN
    blockers := array_append(blockers, 'month_sealing_grace_not_elapsed');
  END IF;
  IF EXISTS (
    SELECT 1 FROM analytics.dirty_scope
    WHERE service_date >= target_month AND service_date < target_month + interval '1 month'
  ) THEN blockers := array_append(blockers, 'month_contains_dirty_scope'); END IF;
  SELECT count(*) INTO expected_days
  FROM operations.timetable_service_dates(target_month, month_end);
  IF expected_days = 0 THEN blockers := array_append(blockers, 'no_expected_service_days'); END IF;

  SELECT count(*) INTO verified_days
  FROM operations.timetable_service_dates(target_month, month_end) AS expected
  JOIN operations.service_day_finalization AS finalization
    ON finalization.service_date = expected.service_date
   AND finalization.aggregate_algorithm_version = algorithm_version
   AND finalization.status = 'verified';
  IF verified_days <> expected_days THEN
    blockers := array_append(blockers, 'not_all_expected_service_days_verified');
  END IF;
  IF EXISTS (
    SELECT 1
    FROM operations.timetable_service_dates(target_month, month_end) AS expected
    LEFT JOIN operations.service_day_finalization AS finalization
      ON finalization.service_date = expected.service_date
     AND finalization.aggregate_algorithm_version = algorithm_version
     AND finalization.status = 'verified'
    WHERE finalization.service_date IS NULL
       OR finalization.schedule_contribution_checksum IS DISTINCT FROM
          analytics.schedule_contribution_checksum(expected.service_date, algorithm_version)
  ) THEN blockers := array_append(blockers, 'daily_schedule_contribution_checksum_mismatch'); END IF;
  IF EXISTS (
    SELECT 1
    FROM operations.timetable_service_dates(target_month, month_end) AS expected
    LEFT JOIN operations.service_day_quality AS quality ON quality.service_date = expected.service_date
    WHERE quality.quality_status IS NULL OR quality.quality_status = 'incomplete'
  ) THEN blockers := array_append(blockers, 'service_day_quality_unacknowledged'); END IF;

  IF cardinality(blockers) > 0 THEN
    INSERT INTO operations.verification_result (
      scope_kind, calendar_month, aggregate_algorithm_version, passed,
      source_row_count, aggregate_row_count, details
    ) VALUES (
      'month', target_month, algorithm_version, false, expected_days, verified_days,
      jsonb_build_object('blockers', blockers, 'expectedDays', expected_days, 'verifiedDays', verified_days)
    ) RETURNING id INTO verification_id_value;
    RETURN jsonb_build_object(
      'month', target_month, 'status', 'blocked', 'serviceDays', expected_days,
      'verifiedDays', verified_days, 'verificationId', verification_id_value,
      'blockers', to_jsonb(blockers)
    );
  END IF;
  PERFORM set_config('atodotren.sealing_month', target_month::text, true);
  PERFORM set_config('atodotren.sealing_algorithm', algorithm_version, true);
  seal_result := operations.seal_month_from_verified_contributions(
    target_month, algorithm_version, checked_at, grace_hours);
  IF seal_result->>'status' = 'sealed' THEN
    SELECT count(*) INTO incomplete_days
    FROM operations.timetable_service_dates(target_month, month_end) AS expected
    JOIN operations.service_day_quality AS quality ON quality.service_date = expected.service_date
    WHERE quality.quality_status = 'incomplete_acknowledged';
    UPDATE operations.month_seal SET incomplete_service_day_count = incomplete_days,
      quality_status = CASE WHEN incomplete_days > 0 THEN 'incomplete_acknowledged' ELSE 'complete' END
    WHERE calendar_month = target_month AND aggregate_algorithm_version = algorithm_version;
    seal_result := seal_result || jsonb_build_object(
      'qualityStatus', CASE WHEN incomplete_days > 0 THEN 'incomplete_acknowledged' ELSE 'complete' END,
      'incompleteServiceDays', incomplete_days);
  END IF;
  IF seal_result->>'status' IN ('sealed','already_sealed') THEN
    PERFORM analytics.reclaim_empty_schedule_month(target_month);
  END IF;
  RETURN seal_result;
END
$function$;
