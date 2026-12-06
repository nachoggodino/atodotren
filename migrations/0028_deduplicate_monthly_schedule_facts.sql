-- Classified monthly facts are the authoritative source for new seals.
-- Historical scopes that cannot be reconstructed byte-for-byte retain their
-- original tables and are explicitly excluded from the derived read views.
SET LOCAL ROLE atodotren_migration_admin;

CREATE TABLE analytics.monthly_schedule_legacy_scope (
  calendar_month date NOT NULL,
  aggregate_algorithm_version text NOT NULL,
  PRIMARY KEY (calendar_month,aggregate_algorithm_version)
);

ALTER TABLE analytics.monthly_stop_schedule RENAME TO monthly_stop_schedule_legacy;
CREATE VIEW analytics.monthly_stop_schedule_derived AS
SELECT calendar_month, weekday_class, network_id, feed_version_id, service_pattern_id, line_id, branch_id, direction, station_id,
  scheduled_seconds AS scheduled_arrival_seconds,
  sum(scheduled_opportunities)::bigint AS scheduled_opportunities,
  sum(valid_delay_observations)::bigint AS valid_delay_observations,
  sum(punctual_count)::bigint AS punctual_count,
  sum(early_count)::bigint AS early_count,
  sum(zero_to_two_count)::bigint AS zero_to_two_count,
  sum(over_two_to_five_count)::bigint AS over_two_to_five_count,
  sum(over_five_to_ten_count)::bigint AS over_five_to_ten_count,
  sum(over_ten_to_fifteen_count)::bigint AS over_ten_to_fifteen_count,
  sum(over_fifteen_count)::bigint AS over_fifteen_count,
  sum(canceled_count)::bigint AS canceled_count,
  sum(skipped_count)::bigint AS skipped_count,
  sum(missing_evidence_count)::bigint AS missing_evidence_count,
  sum(pending_count)::bigint AS pending_count,
  sum(reported_only_count)::bigint AS reported_only_count,
  sum(observed_presence_count)::bigint AS observed_presence_count,
  sum(discrepancy_count)::bigint AS discrepancy_count,
  sum(signed_delay_sum)::bigint AS signed_delay_sum,
  sum(squared_delay_sum) AS squared_delay_sum,
  min(minimum_delay_seconds) AS minimum_delay_seconds,
  max(maximum_delay_seconds) AS maximum_delay_seconds,
  'h30-v1'::text AS histogram_version,
  analytics.histogram_sum(delay_histogram) AS delay_histogram,
  CASE WHEN sum(scheduled_opportunities)=0 THEN 0
    ELSE sum(valid_delay_observations)::numeric / sum(scheduled_opportunities)::numeric
  END::numeric(9,8) AS source_coverage,
  aggregate_algorithm_version
FROM analytics.monthly_schedule_classification_storage
WHERE family='stop'
GROUP BY calendar_month, weekday_class, network_id, feed_version_id, service_pattern_id, line_id, branch_id, direction, station_id, scheduled_seconds, aggregate_algorithm_version;

ALTER TABLE analytics.monthly_segment_schedule RENAME TO monthly_segment_schedule_legacy;
CREATE VIEW analytics.monthly_segment_schedule_derived AS
SELECT calendar_month, weekday_class, network_id, feed_version_id, service_pattern_id, line_id, branch_id, direction, segment_id,
  scheduled_seconds AS upstream_scheduled_seconds,
  sum(scheduled_opportunities)::bigint AS scheduled_opportunities,
  sum(valid_delay_observations)::bigint AS valid_delay_observations,
  sum(punctual_count)::bigint AS punctual_count,
  sum(early_count)::bigint AS early_count,
  sum(zero_to_two_count)::bigint AS zero_to_two_count,
  sum(over_two_to_five_count)::bigint AS over_two_to_five_count,
  sum(over_five_to_ten_count)::bigint AS over_five_to_ten_count,
  sum(over_ten_to_fifteen_count)::bigint AS over_ten_to_fifteen_count,
  sum(over_fifteen_count)::bigint AS over_fifteen_count,
  sum(canceled_count)::bigint AS canceled_count,
  sum(skipped_count)::bigint AS skipped_count,
  sum(missing_evidence_count)::bigint AS missing_evidence_count,
  sum(pending_count)::bigint AS pending_count,
  sum(reported_only_count)::bigint AS reported_only_count,
  sum(observed_presence_count)::bigint AS observed_presence_count,
  sum(discrepancy_count)::bigint AS discrepancy_count,
  sum(signed_delay_sum)::bigint AS signed_delay_sum,
  sum(squared_delay_sum) AS squared_delay_sum,
  min(minimum_delay_seconds) AS minimum_delay_seconds,
  max(maximum_delay_seconds) AS maximum_delay_seconds,
  'h30-v1'::text AS histogram_version,
  analytics.histogram_sum(delay_histogram) AS delay_histogram,
  CASE WHEN sum(scheduled_opportunities)=0 THEN 0
    ELSE sum(valid_delay_observations)::numeric / sum(scheduled_opportunities)::numeric
  END::numeric(9,8) AS source_coverage,
  aggregate_algorithm_version
FROM analytics.monthly_schedule_classification_storage
WHERE family='segment'
GROUP BY calendar_month, weekday_class, network_id, feed_version_id, service_pattern_id, line_id, branch_id, direction, segment_id, scheduled_seconds, aggregate_algorithm_version;

ALTER TABLE analytics.monthly_journey_schedule RENAME TO monthly_journey_schedule_legacy;
CREATE VIEW analytics.monthly_journey_schedule_derived AS
SELECT calendar_month, weekday_class, network_id, feed_version_id, service_pattern_id, line_id, branch_id, direction,
  scheduled_seconds AS scheduled_start_seconds,
  sum(scheduled_opportunities)::bigint AS scheduled_opportunities,
  sum(valid_delay_observations)::bigint AS valid_delay_observations,
  sum(punctual_count)::bigint AS punctual_count,
  sum(early_count)::bigint AS early_count,
  sum(zero_to_two_count)::bigint AS zero_to_two_count,
  sum(over_two_to_five_count)::bigint AS over_two_to_five_count,
  sum(over_five_to_ten_count)::bigint AS over_five_to_ten_count,
  sum(over_ten_to_fifteen_count)::bigint AS over_ten_to_fifteen_count,
  sum(over_fifteen_count)::bigint AS over_fifteen_count,
  sum(canceled_count)::bigint AS canceled_count,
  sum(skipped_count)::bigint AS skipped_count,
  sum(missing_evidence_count)::bigint AS missing_evidence_count,
  sum(pending_count)::bigint AS pending_count,
  sum(reported_only_count)::bigint AS reported_only_count,
  sum(observed_presence_count)::bigint AS observed_presence_count,
  sum(discrepancy_count)::bigint AS discrepancy_count,
  sum(signed_delay_sum)::bigint AS signed_delay_sum,
  sum(squared_delay_sum) AS squared_delay_sum,
  min(minimum_delay_seconds) AS minimum_delay_seconds,
  max(maximum_delay_seconds) AS maximum_delay_seconds,
  'h30-v1'::text AS histogram_version,
  analytics.histogram_sum(delay_histogram) AS delay_histogram,
  CASE WHEN sum(scheduled_opportunities)=0 THEN 0
    ELSE sum(valid_delay_observations)::numeric / sum(scheduled_opportunities)::numeric
  END::numeric(9,8) AS source_coverage,
  aggregate_algorithm_version
FROM analytics.monthly_schedule_classification_storage
WHERE family='journey'
GROUP BY calendar_month, weekday_class, network_id, feed_version_id, service_pattern_id, line_id, branch_id, direction, scheduled_seconds, aggregate_algorithm_version;

-- Compare the exact historical checksum serialization before discarding any
-- redundant scope. A mismatch preserves the original rows, including months
-- sealed before classified facts existed. No guessing or recomputation from
-- missing evidence is performed.
DO $migration$
DECLARE
  item record;
  legacy_checksum text;
  derived_checksum text;
BEGIN
  FOR item IN
    SELECT calendar_month,aggregate_algorithm_version FROM analytics.monthly_stop_schedule_legacy
    UNION SELECT calendar_month,aggregate_algorithm_version FROM analytics.monthly_segment_schedule_legacy
    UNION SELECT calendar_month,aggregate_algorithm_version FROM analytics.monthly_journey_schedule_legacy
    UNION SELECT calendar_month,aggregate_algorithm_version FROM analytics.monthly_schedule_classification_storage
    UNION SELECT calendar_month,aggregate_algorithm_version FROM operations.month_seal
  LOOP
    WITH rows AS (
      SELECT 'stop|' || row_to_json(value)::text AS payload FROM analytics.monthly_stop_schedule_legacy AS value WHERE calendar_month=item.calendar_month AND aggregate_algorithm_version=item.aggregate_algorithm_version
      UNION ALL SELECT 'segment|' || row_to_json(value)::text AS payload FROM analytics.monthly_segment_schedule_legacy AS value WHERE calendar_month=item.calendar_month AND aggregate_algorithm_version=item.aggregate_algorithm_version
      UNION ALL SELECT 'journey|' || row_to_json(value)::text AS payload FROM analytics.monthly_journey_schedule_legacy AS value WHERE calendar_month=item.calendar_month AND aggregate_algorithm_version=item.aggregate_algorithm_version
    )
    SELECT encode(sha256(convert_to(COALESCE(string_agg(payload,E'\n' ORDER BY payload),''),'UTF8')),'hex')
    INTO legacy_checksum FROM rows;
    WITH rows AS (
      SELECT 'stop|' || row_to_json(value)::text AS payload FROM analytics.monthly_stop_schedule_derived AS value WHERE calendar_month=item.calendar_month AND aggregate_algorithm_version=item.aggregate_algorithm_version
      UNION ALL SELECT 'segment|' || row_to_json(value)::text AS payload FROM analytics.monthly_segment_schedule_derived AS value WHERE calendar_month=item.calendar_month AND aggregate_algorithm_version=item.aggregate_algorithm_version
      UNION ALL SELECT 'journey|' || row_to_json(value)::text AS payload FROM analytics.monthly_journey_schedule_derived AS value WHERE calendar_month=item.calendar_month AND aggregate_algorithm_version=item.aggregate_algorithm_version
    )
    SELECT encode(sha256(convert_to(COALESCE(string_agg(payload,E'\n' ORDER BY payload),''),'UTF8')),'hex')
    INTO derived_checksum FROM rows;
    IF legacy_checksum IS DISTINCT FROM derived_checksum THEN
      INSERT INTO analytics.monthly_schedule_legacy_scope VALUES (item.calendar_month,item.aggregate_algorithm_version);
    ELSE
      DELETE FROM analytics.monthly_stop_schedule_legacy WHERE calendar_month=item.calendar_month AND aggregate_algorithm_version=item.aggregate_algorithm_version;
      DELETE FROM analytics.monthly_segment_schedule_legacy WHERE calendar_month=item.calendar_month AND aggregate_algorithm_version=item.aggregate_algorithm_version;
      DELETE FROM analytics.monthly_journey_schedule_legacy WHERE calendar_month=item.calendar_month AND aggregate_algorithm_version=item.aggregate_algorithm_version;
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM analytics.monthly_stop_schedule_legacy) THEN
    TRUNCATE TABLE analytics.monthly_stop_schedule_legacy;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM analytics.monthly_segment_schedule_legacy) THEN
    TRUNCATE TABLE analytics.monthly_segment_schedule_legacy;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM analytics.monthly_journey_schedule_legacy) THEN
    TRUNCATE TABLE analytics.monthly_journey_schedule_legacy;
  END IF;
END
$migration$;

CREATE VIEW analytics.monthly_stop_schedule AS
SELECT derived.* FROM analytics.monthly_stop_schedule_derived AS derived
WHERE NOT EXISTS (
  SELECT 1 FROM analytics.monthly_schedule_legacy_scope AS legacy
  WHERE legacy.calendar_month=derived.calendar_month
    AND legacy.aggregate_algorithm_version=derived.aggregate_algorithm_version
)
UNION ALL
SELECT * FROM analytics.monthly_stop_schedule_legacy;
GRANT SELECT ON analytics.monthly_stop_schedule TO atodotren_ingest_writer, atodotren_backup_reader;

CREATE VIEW analytics.monthly_segment_schedule AS
SELECT derived.* FROM analytics.monthly_segment_schedule_derived AS derived
WHERE NOT EXISTS (
  SELECT 1 FROM analytics.monthly_schedule_legacy_scope AS legacy
  WHERE legacy.calendar_month=derived.calendar_month
    AND legacy.aggregate_algorithm_version=derived.aggregate_algorithm_version
)
UNION ALL
SELECT * FROM analytics.monthly_segment_schedule_legacy;
GRANT SELECT ON analytics.monthly_segment_schedule TO atodotren_ingest_writer, atodotren_backup_reader;

CREATE VIEW analytics.monthly_journey_schedule AS
SELECT derived.* FROM analytics.monthly_journey_schedule_derived AS derived
WHERE NOT EXISTS (
  SELECT 1 FROM analytics.monthly_schedule_legacy_scope AS legacy
  WHERE legacy.calendar_month=derived.calendar_month
    AND legacy.aggregate_algorithm_version=derived.aggregate_algorithm_version
)
UNION ALL
SELECT * FROM analytics.monthly_journey_schedule_legacy;
GRANT SELECT ON analytics.monthly_journey_schedule TO atodotren_ingest_writer, atodotren_backup_reader;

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

  -- Compact into the classified table first. The statement trigger reads
  -- the deleted contributions under the enclosing guarded seal transaction.
  -- Every following verification failure rolls the entire operation back.
  DELETE FROM analytics.monthly_stop_schedule_legacy
  WHERE calendar_month = target_month AND aggregate_algorithm_version = algorithm_version;
  DELETE FROM analytics.monthly_segment_schedule_legacy
  WHERE calendar_month = target_month AND aggregate_algorithm_version = algorithm_version;
  DELETE FROM analytics.monthly_journey_schedule_legacy
  WHERE calendar_month = target_month AND aggregate_algorithm_version = algorithm_version;
  DELETE FROM analytics.monthly_schedule_legacy_scope
  WHERE calendar_month = target_month AND aggregate_algorithm_version = algorithm_version;
  DELETE FROM analytics.monthly_schedule_classification_storage
  WHERE calendar_month = target_month AND aggregate_algorithm_version = algorithm_version;

  DELETE FROM analytics.daily_schedule_contribution_storage
  WHERE service_date >= target_month AND service_date < target_month + interval '1 month'
    AND aggregate_algorithm_version = algorithm_version;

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


  RETURN jsonb_build_object(
    'month', target_month, 'status', 'sealed', 'serviceDays', source_days,
    'contributionRows', contribution_rows, 'monthlyRows', monthly_rows, 'checksum', checksum_value
  );
END
$function$;
