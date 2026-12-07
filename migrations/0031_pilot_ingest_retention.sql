-- Free-plan pilot: raw retention is independent of historical repair retention.
-- The worker must explicitly opt in. Never drop canonical or aggregate relations here.
SET LOCAL ROLE atodotren_migration_admin;

CREATE OR REPLACE FUNCTION operations.prune_pilot_ingest(as_of timestamptz, algorithm_version text)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, operations, ingest, core, analytics
SET lock_timeout = '1s'
AS $function$
DECLARE
  target record;
  blocked boolean;
  dropped text[] := ARRAY[]::text[];
  skipped text[] := ARRAY[]::text[];
  state_deleted bigint := 0;
  live_deleted bigint := 0;
BEGIN
  IF as_of IS NULL OR algorithm_version IS NULL THEN
    RAISE EXCEPTION 'Pilot retention requires a clock and algorithm version';
  END IF;
  IF NOT pg_try_advisory_xact_lock(hashtextextended('pilot-ingest-retention', 0)) THEN
    RETURN jsonb_build_object('status', 'busy');
  END IF;

  FOR target IN
    SELECT p.relname AS family, c.relname AS child_name,
           to_date(right(c.relname, 8), 'YYYYMMDD') AS capture_date
    FROM pg_inherits i
    JOIN pg_class p ON p.oid = i.inhparent
    JOIN pg_class c ON c.oid = i.inhrelid
    WHERE p.relnamespace = 'ingest'::regnamespace
      AND c.relnamespace = p.relnamespace
      AND p.relname IN ('stop_evidence', 'filtered_payload', 'poll_run', 'quarantined_entity')
      AND c.relname ~ ('^' || p.relname || '_[0-9]{8}$')
      AND (to_date(right(c.relname,8),'YYYYMMDD') + 1)::timestamp AT TIME ZONE 'UTC'
        <= as_of - CASE p.relname
          WHEN 'poll_run' THEN interval '3 days'
          WHEN 'quarantined_entity' THEN interval '7 days'
          ELSE interval '24 hours' END
    ORDER BY capture_date DESC, family
    LIMIT 48
  LOOP
    EXIT WHEN cardinality(dropped) >= 12;
    blocked := false;
    BEGIN
      -- Do not queue behind ingestion. PostgreSQL holds these locks only for this short transaction.
      EXECUTE format('LOCK TABLE ONLY ingest.%I IN ACCESS EXCLUSIVE MODE NOWAIT', target.family);
      EXECUTE format('LOCK TABLE ONLY ingest.%I IN ACCESS EXCLUSIVE MODE NOWAIT', target.child_name);
      IF target.family = 'stop_evidence' THEN
        -- A capture partition can span several service dates. Wait for every date.
        -- An update captured after an already closed journey is intentionally outside
        -- the pilot's canonical snapshot; a pre-closure watermark gap is not.
        EXECUTE format($sql$
          SELECT EXISTS (
            SELECT 1 FROM ingest.%I e
            LEFT JOIN core.journey j ON j.service_date=e.service_date
              AND j.feed_version_id=e.feed_version_id AND j.source_trip_id=e.source_trip_id
              AND j.start_time IS NOT DISTINCT FROM e.start_time
            LEFT JOIN operations.service_day_finalization f ON f.service_date=e.service_date
              AND f.aggregate_algorithm_version=$1 AND f.status='verified'
            WHERE e.service_date IS NULL OR j.finalized_at IS NULL
              OR j.last_evidence_at IS NULL
              OR (e.captured_at > j.last_evidence_at AND e.captured_at < j.finalized_at)
              OR f.finalized_at IS NULL OR f.finalized_at > $2 - interval '24 hours'
              OR EXISTS (SELECT 1 FROM analytics.dirty_scope d WHERE d.service_date=e.service_date)
          )$sql$, target.child_name) INTO blocked USING algorithm_version, as_of;
      ELSIF target.family = 'poll_run' THEN
        -- Madrid summaries overlap UTC partitions. Check actual dates and
        -- feeds, never overwrite a summary from a partially pruned source.
        EXECUTE format($sql$
          SELECT EXISTS (
            SELECT 1 FROM (
              SELECT (captured_at AT TIME ZONE 'Europe/Madrid')::date AS service_date,
                     feed_kind, count(*) AS rows, min(captured_at) AS first_at, max(captured_at) AS last_at
              FROM ingest.%I GROUP BY 1,2
            ) r
            LEFT JOIN operations.daily_feed_coverage s
              ON s.service_date=r.service_date AND s.feed_kind=r.feed_kind
            WHERE s.poll_count IS NULL OR s.poll_count < r.rows
              OR s.first_poll_at IS NULL OR s.first_poll_at > r.first_at
              OR s.last_poll_at IS NULL OR s.last_poll_at < r.last_at
              OR NOT EXISTS (
                SELECT 1 FROM operations.service_day_finalization f
                WHERE f.service_date=r.service_date AND f.aggregate_algorithm_version=$1
                  AND f.status='verified'
              )
          )$sql$, target.child_name) INTO blocked USING algorithm_version;
      ELSIF target.family = 'quarantined_entity' THEN
        EXECUTE format($sql$
          SELECT EXISTS (
            SELECT 1 FROM (
              SELECT (captured_at AT TIME ZONE 'Europe/Madrid')::date AS service_date,
                     reason_code, count(*) AS rows
              FROM ingest.%I GROUP BY 1,2
            ) r
            LEFT JOIN operations.daily_quarantine_summary s
              ON s.service_date=r.service_date AND s.reason_code=r.reason_code
            WHERE s.entity_count IS NULL OR s.entity_count < r.rows
              OR NOT EXISTS (
                SELECT 1 FROM operations.service_day_finalization f
                WHERE f.service_date=r.service_date AND f.aggregate_algorithm_version=$1
                  AND f.status='verified'
              )
          )$sql$, target.child_name) INTO blocked USING algorithm_version;
      END IF;
      IF blocked THEN
        skipped := array_append(skipped, target.child_name);
        CONTINUE;
      END IF;
      EXECUTE format('DROP TABLE ingest.%I', target.child_name);
      dropped := array_append(dropped, target.child_name);
    EXCEPTION WHEN lock_not_available OR undefined_table THEN
      skipped := array_append(skipped, target.child_name);
    END;
  END LOOP;

  -- The local spool retains at most 48 hours. Keep dedup state while any raw
  -- evidence for its key remains, including unresolved/open journeys.
  BEGIN
    WITH expired AS (
      SELECT s.evidence_key FROM ingest.evidence_state s
      WHERE s.updated_at < as_of - interval '48 hours'
        AND NOT EXISTS (SELECT 1 FROM ingest.stop_evidence e WHERE e.evidence_key=s.evidence_key)
      ORDER BY s.updated_at
      LIMIT 10000 FOR UPDATE OF s SKIP LOCKED
    )
    DELETE FROM ingest.evidence_state s USING expired
    WHERE s.evidence_key=expired.evidence_key;
    GET DIAGNOSTICS state_deleted = ROW_COUNT;
  EXCEPTION WHEN lock_not_available THEN
    skipped := array_append(skipped, 'evidence_state');
  END;
  BEGIN
    SELECT deleted INTO live_deleted FROM operations.cleanup_live_vehicle_state(as_of,7200,true);
  EXCEPTION WHEN lock_not_available THEN
    skipped := array_append(skipped, 'live_vehicle_state');
  END;
  RETURN jsonb_build_object('status','completed','dropped',dropped,'skipped',skipped,
    'evidenceStatesDeleted',state_deleted,'liveStatesDeleted',live_deleted);
END
$function$;
REVOKE ALL ON FUNCTION operations.prune_pilot_ingest(timestamptz,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION operations.prune_pilot_ingest(timestamptz,text) TO atodotren_ingest_writer;
