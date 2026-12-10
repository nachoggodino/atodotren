-- Shared timetable identity and exact singleton storage for open-month facts.
-- Keep the logical view (names, types, order, values and ID sequence) intact.
-- All existing constraints move either to the immutable slot or the fact.
-- This migration does not change the existing verified monthly seal policy.
SET LOCAL ROLE atodotren_migration_admin;
SET LOCAL search_path = pg_catalog;

LOCK TABLE analytics.daily_schedule_contribution_storage IN ACCESS EXCLUSIVE MODE;
ALTER TABLE analytics.daily_schedule_contribution_storage RENAME TO daily_schedule_contribution_legacy;

CREATE TYPE analytics.schedule_family AS ENUM ('stop','segment','journey');
CREATE TYPE analytics.schedule_weekday AS ENUM ('monday','tuesday','wednesday','thursday','friday','saturday','sunday');
CREATE TYPE analytics.schedule_day_class AS ENUM ('holiday','weekend','ordinary_weekday');

CREATE TABLE analytics.schedule_slot (
  slot_id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  family analytics.schedule_family NOT NULL,
  network_id bigint NOT NULL REFERENCES core.network(id),
  feed_version_id bigint NOT NULL REFERENCES gtfs_static.feed_version(id),
  service_pattern_id bigint NOT NULL REFERENCES core.service_pattern(id),
  line_id bigint NOT NULL REFERENCES core.line(id),
  branch_id bigint NOT NULL REFERENCES core.branch(id),
  direction smallint NOT NULL CHECK (direction IN (0,1)),
  station_id bigint REFERENCES core.station(id),
  segment_id bigint REFERENCES core.segment(id),
  scheduled_seconds integer NOT NULL CHECK (scheduled_seconds BETWEEN 0 AND 359999),
  CHECK ((family='stop' AND station_id IS NOT NULL AND segment_id IS NULL)
    OR (family='segment' AND station_id IS NULL AND segment_id IS NOT NULL)
    OR (family='journey' AND station_id IS NULL AND segment_id IS NULL)),
  UNIQUE NULLS NOT DISTINCT (family,network_id,feed_version_id,service_pattern_id,line_id,branch_id,direction,station_id,segment_id,scheduled_seconds)
);

CREATE TABLE analytics.daily_schedule_contribution_storage (
  id bigint GENERATED ALWAYS AS IDENTITY,
  service_date date NOT NULL,
  slot_id integer NOT NULL REFERENCES analytics.schedule_slot(slot_id),
  weekday_class analytics.schedule_weekday NOT NULL,
  scheduled_opportunities integer NOT NULL CHECK (scheduled_opportunities >= 0),
  valid_delay_observations integer NOT NULL CHECK (valid_delay_observations >= 0),
  punctual_count integer CHECK (punctual_count >= 0),
  early_count integer CHECK (early_count >= 0),
  zero_to_two_count integer CHECK (zero_to_two_count >= 0),
  over_two_to_five_count integer CHECK (over_two_to_five_count >= 0),
  over_five_to_ten_count integer CHECK (over_five_to_ten_count >= 0),
  over_ten_to_fifteen_count integer CHECK (over_ten_to_fifteen_count >= 0),
  over_fifteen_count integer CHECK (over_fifteen_count >= 0),
  canceled_count integer NOT NULL CHECK (canceled_count >= 0),
  skipped_count integer NOT NULL CHECK (skipped_count >= 0),
  missing_evidence_count integer NOT NULL CHECK (missing_evidence_count >= 0),
  pending_count integer NOT NULL CHECK (pending_count >= 0),
  reported_only_count integer NOT NULL CHECK (reported_only_count >= 0),
  observed_presence_count integer NOT NULL CHECK (observed_presence_count >= 0),
  discrepancy_count integer NOT NULL CHECK (discrepancy_count >= 0),
  signed_delay_sum bigint NOT NULL DEFAULT 0,
  squared_delay_sum numeric CHECK (squared_delay_sum >= 0),
  minimum_delay_seconds integer,
  maximum_delay_seconds integer,
  delay_histogram integer[] CHECK (array_length(delay_histogram,1)=72),
  source_coverage numeric(9,8) CHECK (source_coverage BETWEEN 0 AND 1),
  aggregate_algorithm_version text NOT NULL CHECK (aggregate_algorithm_version ~ '^[a-z0-9_.-]{1,40}$'),
  service_day_seconds integer CHECK (service_day_seconds BETWEEN 0 AND 359999),
  civil_date date,
  day_class analytics.schedule_day_class,
  calendar_classification_version text,
  single_compact boolean NOT NULL,
  histogram_compact boolean NOT NULL,
  CHECK ((single_compact AND NOT histogram_compact AND scheduled_opportunities=1
    AND valid_delay_observations IN (0,1) AND signed_delay_sum BETWEEN -2147483648 AND 2147483647
    AND (valid_delay_observations=1 OR signed_delay_sum=0)
    AND punctual_count IS NULL
    AND early_count IS NULL
    AND zero_to_two_count IS NULL
    AND over_two_to_five_count IS NULL
    AND over_five_to_ten_count IS NULL
    AND over_ten_to_fifteen_count IS NULL
    AND over_fifteen_count IS NULL
    AND squared_delay_sum IS NULL
    AND minimum_delay_seconds IS NULL
    AND maximum_delay_seconds IS NULL
    AND delay_histogram IS NULL
    AND source_coverage IS NULL)
    OR (NOT single_compact AND punctual_count IS NOT NULL
    AND early_count IS NOT NULL
    AND zero_to_two_count IS NOT NULL
    AND over_two_to_five_count IS NOT NULL
    AND over_five_to_ten_count IS NOT NULL
    AND over_ten_to_fifteen_count IS NOT NULL
    AND over_fifteen_count IS NOT NULL
    AND squared_delay_sum IS NOT NULL
    AND delay_histogram IS NOT NULL
    AND source_coverage IS NOT NULL)),
  PRIMARY KEY (service_date,id),
  UNIQUE (service_date,slot_id,weekday_class,aggregate_algorithm_version)
) PARTITION BY RANGE (service_date);
CREATE INDEX schedule_fact_algorithm_date_idx
  ON analytics.daily_schedule_contribution_storage (aggregate_algorithm_version,service_date);

GRANT SELECT ON analytics.schedule_slot, analytics.daily_schedule_contribution_storage
  TO atodotren_ingest_writer, atodotren_backup_reader;

-- A private, set-based encoder shared by migration and runtime. Its caller
-- creates a fresh transaction-local stage; no per-row dictionary queries and
-- no mutable global staging table. Only the migration owner can execute it.
CREATE FUNCTION analytics.store_schedule_contributions()
RETURNS bigint
LANGUAGE plpgsql
SET search_path = pg_catalog, analytics, pg_temp
AS $function$
DECLARE
  expected bigint;
  inserted bigint;
  fact_sequence regclass := pg_get_serial_sequence('analytics.daily_schedule_contribution_storage','id')::regclass;
BEGIN
  SELECT count(*) INTO expected FROM pg_temp.schedule_contribution_stage;
  IF EXISTS (SELECT 1 FROM pg_temp.schedule_contribution_stage
    WHERE histogram_version IS DISTINCT FROM 'h30-v1') THEN
    RAISE EXCEPTION 'Unsupported schedule histogram version';
  END IF;
  ANALYZE pg_temp.schedule_contribution_stage;

  INSERT INTO analytics.schedule_slot (family,network_id,feed_version_id,service_pattern_id,line_id,branch_id,direction,station_id,segment_id,scheduled_seconds)
  SELECT k.family,k.network_id,k.feed_version_id,k.service_pattern_id,k.line_id,k.branch_id,k.direction,k.station_id,k.segment_id,k.scheduled_seconds
  FROM (SELECT DISTINCT family::analytics.schedule_family AS family,network_id,feed_version_id,service_pattern_id,line_id,branch_id,direction,station_id,segment_id,scheduled_seconds
    FROM pg_temp.schedule_contribution_stage) k
  WHERE NOT EXISTS (SELECT 1 FROM analytics.schedule_slot d
    WHERE d.family = k.family
      AND d.network_id = k.network_id
      AND d.feed_version_id = k.feed_version_id
      AND d.service_pattern_id = k.service_pattern_id
      AND d.line_id = k.line_id
      AND d.branch_id = k.branch_id
      AND d.direction = k.direction
      AND d.station_id IS NOT DISTINCT FROM k.station_id
      AND d.segment_id IS NOT DISTINCT FROM k.segment_id
      AND d.scheduled_seconds = k.scheduled_seconds)
  ON CONFLICT (family,network_id,feed_version_id,service_pattern_id,line_id,branch_id,direction,station_id,segment_id,scheduled_seconds) DO NOTHING;

  INSERT INTO analytics.daily_schedule_contribution_storage (
    id, service_date, weekday_class, scheduled_opportunities, valid_delay_observations, punctual_count, early_count, zero_to_two_count, over_two_to_five_count, over_five_to_ten_count, over_ten_to_fifteen_count, over_fifteen_count, canceled_count, skipped_count, missing_evidence_count, pending_count, reported_only_count, observed_presence_count, discrepancy_count, signed_delay_sum, squared_delay_sum, minimum_delay_seconds, maximum_delay_seconds, delay_histogram, source_coverage, aggregate_algorithm_version, service_day_seconds, civil_date, day_class, calendar_classification_version, slot_id, single_compact, histogram_compact
  ) OVERRIDING SYSTEM VALUE
  SELECT
    COALESCE(f.id,nextval(fact_sequence)),
    f.service_date,
    f.weekday_class::analytics.schedule_weekday,
    f.scheduled_opportunities,
    f.valid_delay_observations,
    CASE WHEN encoding.single_compact THEN NULL ELSE f.punctual_count END,
    CASE WHEN encoding.single_compact THEN NULL ELSE f.early_count END,
    CASE WHEN encoding.single_compact THEN NULL ELSE f.zero_to_two_count END,
    CASE WHEN encoding.single_compact THEN NULL ELSE f.over_two_to_five_count END,
    CASE WHEN encoding.single_compact THEN NULL ELSE f.over_five_to_ten_count END,
    CASE WHEN encoding.single_compact THEN NULL ELSE f.over_ten_to_fifteen_count END,
    CASE WHEN encoding.single_compact THEN NULL ELSE f.over_fifteen_count END,
    f.canceled_count,
    f.skipped_count,
    f.missing_evidence_count,
    f.pending_count,
    f.reported_only_count,
    f.observed_presence_count,
    f.discrepancy_count,
    f.signed_delay_sum,
    CASE WHEN encoding.single_compact THEN NULL ELSE f.squared_delay_sum END,
    CASE WHEN encoding.single_compact THEN NULL ELSE f.minimum_delay_seconds END,
    CASE WHEN encoding.single_compact THEN NULL ELSE f.maximum_delay_seconds END,
    CASE WHEN encoding.single_compact THEN NULL WHEN encoding.sparse_ok THEN (SELECT array_agg(NULLIF(v,0) ORDER BY n) FROM unnest(f.delay_histogram) WITH ORDINALITY AS b(v,n)) ELSE f.delay_histogram END,
    CASE WHEN encoding.single_compact THEN NULL ELSE f.source_coverage END,
    f.aggregate_algorithm_version,
    f.service_day_seconds,
    f.civil_date,
    f.day_class::analytics.schedule_day_class,
    f.calendar_classification_version,
    d.slot_id,
    encoding.single_compact,
    NOT encoding.single_compact AND encoding.sparse_ok
  FROM pg_temp.schedule_contribution_stage f
  JOIN analytics.schedule_slot d ON d.family = f.family::analytics.schedule_family
      AND d.network_id = f.network_id
      AND d.feed_version_id = f.feed_version_id
      AND d.service_pattern_id = f.service_pattern_id
      AND d.line_id = f.line_id
      AND d.branch_id = f.branch_id
      AND d.direction = f.direction
      AND d.station_id IS NOT DISTINCT FROM f.station_id
      AND d.segment_id IS NOT DISTINCT FROM f.segment_id
      AND d.scheduled_seconds = f.scheduled_seconds
  CROSS JOIN LATERAL (
    SELECT CASE WHEN f.scheduled_opportunities=1 AND f.valid_delay_observations IN (0,1)
      AND f.signed_delay_sum BETWEEN -2147483648 AND 2147483647
      AND (f.valid_delay_observations=1 OR f.signed_delay_sum=0) THEN
        f.punctual_count IS NOT DISTINCT FROM (CASE WHEN f.valid_delay_observations=1 AND f.signed_delay_sum <= 120 THEN 1 ELSE 0 END)
        AND f.early_count IS NOT DISTINCT FROM (CASE WHEN f.valid_delay_observations=1 AND f.signed_delay_sum < 0 THEN 1 ELSE 0 END)
        AND f.zero_to_two_count IS NOT DISTINCT FROM (CASE WHEN f.valid_delay_observations=1 AND f.signed_delay_sum BETWEEN 0 AND 120 THEN 1 ELSE 0 END)
        AND f.over_two_to_five_count IS NOT DISTINCT FROM (CASE WHEN f.valid_delay_observations=1 AND f.signed_delay_sum > 120 AND f.signed_delay_sum <= 300 THEN 1 ELSE 0 END)
        AND f.over_five_to_ten_count IS NOT DISTINCT FROM (CASE WHEN f.valid_delay_observations=1 AND f.signed_delay_sum > 300 AND f.signed_delay_sum <= 600 THEN 1 ELSE 0 END)
        AND f.over_ten_to_fifteen_count IS NOT DISTINCT FROM (CASE WHEN f.valid_delay_observations=1 AND f.signed_delay_sum > 600 AND f.signed_delay_sum <= 900 THEN 1 ELSE 0 END)
        AND f.over_fifteen_count IS NOT DISTINCT FROM (CASE WHEN f.valid_delay_observations=1 AND f.signed_delay_sum > 900 THEN 1 ELSE 0 END)
        AND f.squared_delay_sum::text IS NOT DISTINCT FROM (f.signed_delay_sum::numeric * f.signed_delay_sum::numeric)::text
        AND f.minimum_delay_seconds IS NOT DISTINCT FROM (CASE WHEN f.valid_delay_observations=1 THEN f.signed_delay_sum::integer END)
        AND f.maximum_delay_seconds IS NOT DISTINCT FROM (CASE WHEN f.valid_delay_observations=1 THEN f.signed_delay_sum::integer END)
        AND f.delay_histogram IS NOT DISTINCT FROM (analytics.histogram_30s(CASE WHEN f.valid_delay_observations=1 THEN ARRAY[f.signed_delay_sum::integer] ELSE NULL::integer[] END))
        AND f.source_coverage::text IS NOT DISTINCT FROM (f.valid_delay_observations::numeric(9,8))::text
      ELSE false END AS single_compact,
      COALESCE(array_ndims(f.delay_histogram)=1 AND array_lower(f.delay_histogram,1)=1
        AND array_length(f.delay_histogram,1)=72 AND array_position(f.delay_histogram,NULL::integer) IS NULL,false) AS sparse_ok
  ) encoding;
  GET DIAGNOSTICS inserted = ROW_COUNT;
  IF inserted <> expected THEN RAISE EXCEPTION 'Schedule encoder row count mismatch'; END IF;
  RETURN inserted;
END
$function$;
REVOKE ALL ON FUNCTION analytics.store_schedule_contributions() FROM PUBLIC;

DO $migration$
DECLARE
  child record;
  old_sequence regclass := pg_get_serial_sequence('analytics.daily_schedule_contribution_legacy','id')::regclass;
  new_sequence regclass := pg_get_serial_sequence('analytics.daily_schedule_contribution_storage','id')::regclass;
  old_last bigint;
  old_called boolean;
  old_count bigint;
  new_count bigint;
  mismatch boolean;
  recompute_definition text := pg_get_functiondef('analytics.recompute_schedule_contribution(date,text)'::regprocedure);
  seal_definition text := pg_get_functiondef('analytics.compact_sealed_schedule_classification()'::regprocedure);
  insert_target constant text := 'INSERT INTO analytics.daily_schedule_contribution_storage (';
  stage_target constant text := 'INSERT INTO pg_temp.schedule_contribution_stage (';
  flush_point constant text := 'SELECT count(*) INTO contribution_rows FROM analytics.daily_schedule_contribution';
  stage_setup constant text := $stage$
  CREATE TEMP TABLE schedule_contribution_stage ON COMMIT DROP AS
    SELECT * FROM analytics.daily_schedule_contribution WITH NO DATA;
  ALTER TABLE pg_temp.schedule_contribution_stage ALTER COLUMN histogram_version SET DEFAULT 'h30-v1';
  CREATE TRIGGER classify_stage BEFORE INSERT ON pg_temp.schedule_contribution_stage
    FOR EACH ROW EXECUTE FUNCTION analytics.classify_schedule_contribution();
  $stage$;
  read_projection constant text := $projection$
      f.id AS id,
      f.service_date AS service_date,
      d.family::text AS family,
      (f.weekday_class)::text AS weekday_class,
      d.network_id AS network_id,
      d.feed_version_id AS feed_version_id,
      d.service_pattern_id AS service_pattern_id,
      d.line_id AS line_id,
      d.branch_id AS branch_id,
      d.direction AS direction,
      d.station_id AS station_id,
      d.segment_id AS segment_id,
      d.scheduled_seconds AS scheduled_seconds,
      (f.scheduled_opportunities)::bigint AS scheduled_opportunities,
      (f.valid_delay_observations)::bigint AS valid_delay_observations,
      (CASE WHEN f.single_compact THEN CASE WHEN f.valid_delay_observations=1 AND f.signed_delay_sum <= 120 THEN 1 ELSE 0 END ELSE f.punctual_count END)::bigint AS punctual_count,
      (CASE WHEN f.single_compact THEN CASE WHEN f.valid_delay_observations=1 AND f.signed_delay_sum < 0 THEN 1 ELSE 0 END ELSE f.early_count END)::bigint AS early_count,
      (CASE WHEN f.single_compact THEN CASE WHEN f.valid_delay_observations=1 AND f.signed_delay_sum BETWEEN 0 AND 120 THEN 1 ELSE 0 END ELSE f.zero_to_two_count END)::bigint AS zero_to_two_count,
      (CASE WHEN f.single_compact THEN CASE WHEN f.valid_delay_observations=1 AND f.signed_delay_sum > 120 AND f.signed_delay_sum <= 300 THEN 1 ELSE 0 END ELSE f.over_two_to_five_count END)::bigint AS over_two_to_five_count,
      (CASE WHEN f.single_compact THEN CASE WHEN f.valid_delay_observations=1 AND f.signed_delay_sum > 300 AND f.signed_delay_sum <= 600 THEN 1 ELSE 0 END ELSE f.over_five_to_ten_count END)::bigint AS over_five_to_ten_count,
      (CASE WHEN f.single_compact THEN CASE WHEN f.valid_delay_observations=1 AND f.signed_delay_sum > 600 AND f.signed_delay_sum <= 900 THEN 1 ELSE 0 END ELSE f.over_ten_to_fifteen_count END)::bigint AS over_ten_to_fifteen_count,
      (CASE WHEN f.single_compact THEN CASE WHEN f.valid_delay_observations=1 AND f.signed_delay_sum > 900 THEN 1 ELSE 0 END ELSE f.over_fifteen_count END)::bigint AS over_fifteen_count,
      (f.canceled_count)::bigint AS canceled_count,
      (f.skipped_count)::bigint AS skipped_count,
      (f.missing_evidence_count)::bigint AS missing_evidence_count,
      (f.pending_count)::bigint AS pending_count,
      (f.reported_only_count)::bigint AS reported_only_count,
      (f.observed_presence_count)::bigint AS observed_presence_count,
      (f.discrepancy_count)::bigint AS discrepancy_count,
      f.signed_delay_sum AS signed_delay_sum,
      CASE WHEN f.single_compact THEN f.signed_delay_sum::numeric * f.signed_delay_sum::numeric ELSE f.squared_delay_sum END AS squared_delay_sum,
      CASE WHEN f.single_compact THEN CASE WHEN f.valid_delay_observations=1 THEN f.signed_delay_sum::integer END ELSE f.minimum_delay_seconds END AS minimum_delay_seconds,
      CASE WHEN f.single_compact THEN CASE WHEN f.valid_delay_observations=1 THEN f.signed_delay_sum::integer END ELSE f.maximum_delay_seconds END AS maximum_delay_seconds,
      'h30-v1'::text AS histogram_version,
      CASE WHEN f.single_compact THEN analytics.histogram_30s(CASE WHEN f.valid_delay_observations=1 THEN ARRAY[f.signed_delay_sum::integer] ELSE NULL::integer[] END) WHEN f.histogram_compact THEN analytics.expand_schedule_histogram(f.delay_histogram) ELSE f.delay_histogram END AS delay_histogram,
      (CASE WHEN f.single_compact THEN f.valid_delay_observations::numeric(9,8) ELSE f.source_coverage END)::numeric(9,8) AS source_coverage,
      f.aggregate_algorithm_version AS aggregate_algorithm_version,
      f.service_day_seconds AS service_day_seconds,
      f.civil_date AS civil_date,
      (f.day_class)::text AS day_class,
      f.calendar_classification_version AS calendar_classification_version
  $projection$;
  first_insert integer;
BEGIN
  EXECUTE format('SELECT last_value,is_called FROM %s',old_sequence) INTO old_last,old_called;
  -- Freeze the previous view definition against the renamed physical OID.
  EXECUTE 'CREATE TEMP VIEW previous_schedule_contribution AS ' ||
    pg_get_viewdef('analytics.daily_schedule_contribution'::regclass,false);
  CREATE TEMP TABLE schedule_contribution_stage ON COMMIT DROP AS
    SELECT * FROM pg_temp.previous_schedule_contribution WITH NO DATA;
  FOR child IN
    SELECT c.relname,pg_get_expr(c.relpartbound,c.oid) AS bounds
    FROM pg_inherits i JOIN pg_class c ON c.oid=i.inhrelid
    WHERE i.inhparent='analytics.daily_schedule_contribution_legacy'::regclass
    ORDER BY c.relname
  LOOP
    EXECUTE format('ALTER TABLE analytics.%I RENAME TO %I',child.relname,child.relname||'_legacy');
    EXECUTE format('CREATE TABLE analytics.%I PARTITION OF analytics.daily_schedule_contribution_storage %s WITH (toast_tuple_target=512)',child.relname,child.bounds);
    EXECUTE format('GRANT SELECT ON analytics.%I TO atodotren_backup_reader',child.relname);
  END LOOP;
  -- Copy the already classified logical values without running the calendar
  -- classifier again or replacing any old identity.
  INSERT INTO pg_temp.schedule_contribution_stage SELECT * FROM pg_temp.previous_schedule_contribution;
  PERFORM analytics.store_schedule_contributions();
  PERFORM setval(new_sequence,old_last,old_called);
  DROP TABLE pg_temp.schedule_contribution_stage;
  EXECUTE 'CREATE OR REPLACE VIEW analytics.daily_schedule_contribution AS SELECT ' ||
    read_projection || ' FROM analytics.daily_schedule_contribution_storage f JOIN analytics.schedule_slot d USING (slot_id)';
  SELECT count(*) INTO old_count FROM pg_temp.previous_schedule_contribution;
  SELECT count(*) INTO new_count FROM analytics.daily_schedule_contribution;
  SELECT EXISTS (
    SELECT row_to_json(t)::text FROM pg_temp.previous_schedule_contribution t
    EXCEPT ALL SELECT row_to_json(t)::text FROM analytics.daily_schedule_contribution t
  ) INTO mismatch;
  IF old_count<>new_count OR mismatch THEN RAISE EXCEPTION 'Normalized schedule reconstruction mismatch'; END IF;
  DROP VIEW pg_temp.previous_schedule_contribution;

  -- Retain the three original aggregate SELECTs and calendar classification,
  -- but stage their results and encode once before computing the checksum.
  IF (length(recompute_definition)-length(replace(recompute_definition,insert_target,'')))/length(insert_target)<>3
    OR position(flush_point IN recompute_definition)=0 THEN
    RAISE EXCEPTION 'Unexpected schedule writer contract';
  END IF;
  recompute_definition := replace(recompute_definition,insert_target,stage_target);
  first_insert := position(stage_target IN recompute_definition);
  recompute_definition := overlay(recompute_definition PLACING stage_setup FROM first_insert FOR 0);
  recompute_definition := replace(recompute_definition,flush_point,
    'PERFORM analytics.store_schedule_contributions(); DROP TABLE pg_temp.schedule_contribution_stage; '||flush_point);
  EXECUTE recompute_definition;

  -- The existing verified seal still consumes its deleted-row transition
  -- table. Decode with the same projection as the compatibility read view.
  IF position('FROM deleted_schedule_contribution' IN seal_definition)=0 THEN
    RAISE EXCEPTION 'Unexpected seal transition contract';
  END IF;
  seal_definition := replace(seal_definition,'FROM deleted_schedule_contribution',
    'FROM (SELECT '||read_projection||' FROM deleted_schedule_contribution f JOIN analytics.schedule_slot d USING (slot_id)) AS logical_rows');
  EXECUTE seal_definition;

  DROP TABLE analytics.daily_schedule_contribution_legacy;
END
$migration$;

CREATE TRIGGER compact_classification_on_successful_seal
AFTER DELETE ON analytics.daily_schedule_contribution_storage
REFERENCING OLD TABLE AS deleted_schedule_contribution
FOR EACH STATEMENT EXECUTE FUNCTION analytics.compact_sealed_schedule_classification();

-- Pure histogram reconstruction is needed by existing private readers only.
GRANT EXECUTE ON FUNCTION analytics.histogram_30s(integer[])
  TO atodotren_ingest_writer, atodotren_backup_reader;
