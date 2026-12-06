-- Compute each canonical day signature once per planner invocation.
-- No stored checksum cache: the same current snapshot is checked on every
-- authorization/drop, including late evidence and cross-midnight service dates.
SET LOCAL ROLE atodotren_migration_admin;

CREATE OR REPLACE FUNCTION operations.retention_candidates_without_evidence_watermark(as_of timestamptz, algorithm_version text)
RETURNS TABLE(
  family text,
  target_date date,
  partition_names text[],
  expired boolean,
  authorized boolean,
  blockers text[],
  source_rows bigint,
  source_checksum text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, operations, analytics, core, ingest
AS $function$
DECLARE
  item record;
  signature record;
  candidate_family text;
  candidate_date date;
  candidate_source_rows bigint;
  candidate_source_checksum text;
  candidate_partition_names text[];
  candidate_expired boolean;
  candidate_blockers text[];
  candidate_authorized boolean;
  finalization operations.service_day_finalization%ROWTYPE;
  evidence_uncanonicalized bigint;
  child_name text;
BEGIN
  FOR item IN
    WITH parents(schema_name, parent_name, family_name) AS (
      VALUES
        ('ingest'::text, 'filtered_payload'::text, 'filtered_payload'::text),
        ('ingest', 'stop_evidence', 'stop_evidence'),
        ('ingest', 'poll_run', 'poll_run'),
        ('ingest', 'quarantined_entity', 'quarantined_entity')
    )
    SELECT parents.family_name, parents.parent_name, child.relname AS child_name,
      to_date(substring(child.relname FROM '([0-9]{8})$'), 'YYYYMMDD') AS partition_date
    FROM parents
    JOIN pg_namespace parent_ns ON parent_ns.nspname = parents.schema_name
    JOIN pg_class parent ON parent.relnamespace = parent_ns.oid AND parent.relname = parents.parent_name
    JOIN pg_inherits inheritance ON inheritance.inhparent = parent.oid
    JOIN pg_class child ON child.oid = inheritance.inhrelid
    WHERE child.relname ~ ('^' || parents.parent_name || '_[0-9]{8}$')
    ORDER BY partition_date, parents.family_name
  LOOP
    candidate_family := item.family_name;
    candidate_date := item.partition_date;
    candidate_blockers := ARRAY[]::text[];
    candidate_expired := CASE candidate_family
      WHEN 'filtered_payload' THEN candidate_date + 1 <= (as_of - interval '48 hours')::date
      WHEN 'stop_evidence' THEN candidate_date + 1 <= (as_of - interval '7 days')::date
      ELSE candidate_date + 1 <= (as_of - interval '30 days')::date END;
    IF NOT candidate_expired THEN candidate_blockers := array_append(candidate_blockers, 'not_expired'); END IF;
    SELECT * INTO signature FROM operations.partition_signature(candidate_family, candidate_date);
    candidate_source_rows := signature.source_rows;
    candidate_source_checksum := signature.source_checksum;
    candidate_partition_names := signature.partition_names;

    IF candidate_family = 'stop_evidence' AND candidate_expired THEN
      child_name := 'stop_evidence_' || to_char(candidate_date, 'YYYYMMDD');
      EXECUTE format($sql$
        SELECT count(*) FROM ingest.%I AS evidence
        WHERE evidence.service_date IS NULL OR NOT EXISTS (
          SELECT 1 FROM core.journey AS journey
          WHERE journey.service_date = evidence.service_date
            AND journey.feed_version_id = evidence.feed_version_id
            AND journey.source_trip_id = evidence.source_trip_id
            AND journey.start_time IS NOT DISTINCT FROM evidence.start_time
        )$sql$, child_name) INTO evidence_uncanonicalized;
      IF evidence_uncanonicalized > 0 THEN candidate_blockers := array_append(candidate_blockers, 'uncanonicalized_evidence'); END IF;
    ELSIF candidate_family = 'poll_run' AND candidate_source_rows > 0 THEN
      IF COALESCE((SELECT sum(poll_count) FROM operations.daily_feed_coverage WHERE service_date = candidate_date), 0) <> candidate_source_rows THEN
        candidate_blockers := array_append(candidate_blockers, 'coverage_summary_missing_or_stale');
      END IF;
    ELSIF candidate_family = 'quarantined_entity' AND candidate_source_rows > 0 THEN
      IF COALESCE((SELECT sum(entity_count) FROM operations.daily_quarantine_summary WHERE service_date = candidate_date), 0) <> candidate_source_rows THEN
        candidate_blockers := array_append(candidate_blockers, 'quarantine_summary_missing_or_stale');
      END IF;
    END IF;
    candidate_authorized := EXISTS (
      SELECT 1 FROM operations.retention_ledger AS ledger
      WHERE ledger.family = candidate_family AND ledger.target_date = candidate_date
        AND ledger.aggregate_algorithm_version = algorithm_version
        AND ledger.source_checksum = candidate_source_checksum
        AND ledger.applied_at IS NULL AND ledger.revoked_at IS NULL
    );
    IF NOT candidate_authorized THEN candidate_blockers := array_append(candidate_blockers, 'authorization_missing'); END IF;
    family := candidate_family;
    target_date := candidate_date;
    partition_names := candidate_partition_names;
    expired := candidate_expired;
    authorized := candidate_authorized;
    blockers := candidate_blockers;
    source_rows := candidate_source_rows;
    source_checksum := candidate_source_checksum;
    RETURN NEXT;
  END LOOP;

  FOR item IN
    SELECT child.relname AS child_name,
      to_date(substring(child.relname FROM '([0-9]{8})$'), 'YYYYMMDD') AS partition_date
    FROM pg_namespace parent_ns
    JOIN pg_class parent ON parent.relnamespace = parent_ns.oid AND parent.relname = 'journey'
    JOIN pg_inherits inheritance ON inheritance.inhparent = parent.oid
    JOIN pg_class child ON child.oid = inheritance.inhrelid
    WHERE parent_ns.nspname = 'core' AND child.relname ~ '^journey_[0-9]{8}$'
    ORDER BY partition_date
  LOOP
    candidate_family := 'canonical_detail';
    candidate_date := item.partition_date;
    candidate_blockers := ARRAY[]::text[];
    candidate_expired := candidate_date < ((as_of AT TIME ZONE 'Europe/Madrid')::date - 30);
    IF NOT candidate_expired THEN candidate_blockers := array_append(candidate_blockers, 'not_expired'); END IF;
    BEGIN
      SELECT * INTO signature FROM operations.partition_signature(candidate_family, candidate_date);
      candidate_source_rows := signature.source_rows;
      candidate_source_checksum := signature.source_checksum;
      candidate_partition_names := signature.partition_names;
    EXCEPTION WHEN OTHERS THEN
      candidate_source_rows := 0;
      candidate_source_checksum := repeat('0', 64);
      candidate_partition_names := ARRAY['core.journey_stop_' || to_char(candidate_date, 'YYYYMMDD'), 'core.journey_' || to_char(candidate_date, 'YYYYMMDD')];
      candidate_blockers := array_append(candidate_blockers, 'paired_partition_missing');
    END;
    IF EXISTS (SELECT 1 FROM analytics.dirty_scope WHERE service_date = candidate_date) THEN
      candidate_blockers := array_append(candidate_blockers, 'aggregation_dirty');
    END IF;
    SELECT * INTO finalization FROM operations.service_day_finalization
    WHERE service_date = candidate_date AND aggregate_algorithm_version = algorithm_version AND status = 'verified';
    IF NOT FOUND THEN
      candidate_blockers := array_append(candidate_blockers, 'service_day_not_verified');
    ELSE
      IF finalization.source_checksum <> candidate_source_checksum THEN
        candidate_blockers := array_append(candidate_blockers, 'source_checksum_changed');
      END IF;
      IF finalization.aggregate_checksum <> analytics.daily_checksum(candidate_date, algorithm_version) THEN
        candidate_blockers := array_append(candidate_blockers, 'aggregate_checksum_changed');
      END IF;
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM operations.month_seal
      WHERE calendar_month = date_trunc('month', candidate_date)::date
        AND aggregate_algorithm_version = algorithm_version AND status = 'sealed'
    ) THEN candidate_blockers := array_append(candidate_blockers, 'month_not_sealed'); END IF;
    candidate_authorized := EXISTS (
      SELECT 1 FROM operations.retention_ledger AS ledger
      WHERE ledger.family = candidate_family AND ledger.target_date = candidate_date
        AND ledger.aggregate_algorithm_version = algorithm_version
        AND ledger.source_checksum = candidate_source_checksum
        AND ledger.aggregate_checksum IS NOT DISTINCT FROM finalization.aggregate_checksum
        AND ledger.applied_at IS NULL AND ledger.revoked_at IS NULL
    );
    IF NOT candidate_authorized THEN candidate_blockers := array_append(candidate_blockers, 'authorization_missing'); END IF;
    family := candidate_family;
    target_date := candidate_date;
    partition_names := candidate_partition_names;
    expired := candidate_expired;
    authorized := candidate_authorized;
    blockers := candidate_blockers;
    source_rows := candidate_source_rows;
    source_checksum := candidate_source_checksum;
    RETURN NEXT;
  END LOOP;
END
$function$;


CREATE OR REPLACE FUNCTION operations.retention_candidates(as_of timestamptz, algorithm_version text)
RETURNS TABLE(
  family text, target_date date, partition_names text[], expired boolean,
  authorized boolean, blockers text[], source_rows bigint, source_checksum text
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog, operations, analytics, core, ingest
AS $function$
  WITH candidates AS MATERIALIZED (
    SELECT * FROM operations.retention_candidates_without_evidence_watermark(as_of, algorithm_version)
  ), evidence_dates AS MATERIALIZED (
    SELECT DISTINCT evidence.service_date
    FROM candidates AS candidate
    JOIN ingest.stop_evidence AS evidence
      ON candidate.family = 'stop_evidence'
     AND evidence.captured_at >= candidate.target_date::timestamptz
     AND evidence.captured_at < (candidate.target_date + 1)::timestamptz
    WHERE evidence.service_date IS NOT NULL
  ), signatures AS MATERIALIZED (
    SELECT dates.service_date,
      CASE WHEN candidate.target_date IS NOT NULL
           AND NOT ('paired_partition_missing' = ANY(candidate.blockers))
        THEN candidate.source_checksum
        ELSE analytics.canonical_source_checksum(dates.service_date)
      END AS checksum
    FROM evidence_dates AS dates
    LEFT JOIN candidates AS candidate
      ON candidate.family = 'canonical_detail' AND candidate.target_date = dates.service_date
  )
  SELECT candidate.family, candidate.target_date, candidate.partition_names, candidate.expired,
    candidate.authorized,
    CASE WHEN candidate.family = 'stop_evidence' AND EXISTS (
      SELECT 1
      FROM ingest.stop_evidence AS evidence
      LEFT JOIN core.journey AS journey
        ON journey.service_date = evidence.service_date
       AND journey.feed_version_id = evidence.feed_version_id
       AND journey.source_trip_id = evidence.source_trip_id
       AND journey.start_time IS NOT DISTINCT FROM evidence.start_time
      LEFT JOIN operations.service_day_finalization AS finalization
        ON finalization.service_date = evidence.service_date
       AND finalization.aggregate_algorithm_version = algorithm_version
       AND finalization.status = 'verified'
      LEFT JOIN signatures AS signature ON signature.service_date = evidence.service_date
      WHERE evidence.captured_at >= candidate.target_date::timestamptz
        AND evidence.captured_at < (candidate.target_date + 1)::timestamptz
        AND (
          journey.finalized_at IS NULL
          OR journey.last_evidence_at IS NULL
          OR journey.last_evidence_at < evidence.captured_at
          OR finalization.service_date IS NULL
          OR finalization.source_checksum IS DISTINCT FROM signature.checksum
        )
    ) THEN array_append(candidate.blockers, 'canonical_evidence_watermark_incomplete')
    ELSE candidate.blockers END,
    candidate.source_rows, candidate.source_checksum
  FROM candidates AS candidate
$function$;
