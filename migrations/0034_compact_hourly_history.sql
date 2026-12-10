-- Preserve the exact logical hourly rows (including JSON checksum serialization)
-- while storing sparse histograms and bounded daily counters. Rebuild once,
-- rather than accumulating dead tuples or widening the public read contract.
SET LOCAL ROLE atodotren_migration_admin;
SET LOCAL search_path = pg_catalog;

DO $migration$
DECLARE
  relation_name text;
  source_oid regclass;
  legacy_name text;
  storage_name text;
  dependent_views jsonb;
  item jsonb;
  column_list text;
  read_projection text;
  counter_name text;
  fk record;
  mismatch boolean;
  source_count bigint;
  restored_count bigint;
  recompute_definition text := pg_get_functiondef('analytics.recompute_daily(date,text)'::regprocedure);
  counter_names constant text[] := ARRAY[
    'scheduled_opportunities','valid_delay_observations','punctual_count',
    'early_count','zero_to_two_count','over_two_to_five_count','over_five_to_ten_count',
    'over_ten_to_fifteen_count','over_fifteen_count','canceled_count','skipped_count',
    'missing_evidence_count','pending_count','reported_only_count','observed_presence_count',
    'discrepancy_count'
  ];
BEGIN
  FOREACH relation_name IN ARRAY ARRAY['daily_stop_call_hour','daily_segment_hour','daily_journey_hour'] LOOP
    source_oid := format('analytics.%I',relation_name)::regclass;
    legacy_name := relation_name || '_legacy';
    storage_name := relation_name || '_storage';

    EXECUTE format('LOCK TABLE analytics.%I IN ACCESS EXCLUSIVE MODE',relation_name);
    -- Capture view SQL before the rename: dependencies are otherwise bound to
    -- the old physical OID, not to the compatibility view.
    SELECT COALESCE(jsonb_agg(jsonb_build_object('schema',n.nspname,'name',v.relname,
      'definition',pg_get_viewdef(v.oid,false)) ORDER BY n.nspname,v.relname),'[]'::jsonb)
    INTO dependent_views
    FROM (
      SELECT DISTINCT r.ev_class FROM pg_depend d
      JOIN pg_rewrite r ON r.oid=d.objid AND d.classid='pg_rewrite'::regclass
      WHERE d.refobjid=source_oid AND d.refclassid='pg_class'::regclass
    ) AS dep
    JOIN pg_class v ON v.oid=dep.ev_class AND v.relkind='v'
    JOIN pg_namespace n ON n.oid=v.relnamespace;

    SELECT string_agg(quote_ident(attname),',' ORDER BY attnum),
      string_agg(CASE WHEN attname='delay_histogram' THEN
        'CASE WHEN histogram_compact THEN analytics.expand_schedule_histogram(delay_histogram) ELSE delay_histogram END AS delay_histogram'
        WHEN attname=ANY(counter_names) THEN format('%I::bigint AS %I',attname,attname)
        ELSE quote_ident(attname) END,',' ORDER BY attnum)
    INTO column_list,read_projection FROM pg_attribute
    WHERE attrelid=source_oid AND attnum>0 AND NOT attisdropped;

    EXECUTE format('ALTER TABLE analytics.%I RENAME TO %I',relation_name,legacy_name);
    EXECUTE format('CREATE TABLE analytics.%I (LIKE analytics.%I INCLUDING ALL)',storage_name,legacy_name);

    -- Daily bucket counts cannot exceed 2^31-1 in the supported workload.
    -- PostgreSQL rejects overflow during upgrade or future inserts, never
    -- truncating values. Keep delay sums, identifiers and squares wide.
    FOREACH counter_name IN ARRAY counter_names LOOP
      EXECUTE format('ALTER TABLE analytics.%I ALTER COLUMN %I TYPE integer',storage_name,counter_name);
    END LOOP;
    -- LIKE does not copy foreign keys.
    FOR fk IN SELECT conname,pg_get_constraintdef(oid) AS definition
      FROM pg_constraint WHERE conrelid=source_oid AND contype='f'
    LOOP
      EXECUTE format('ALTER TABLE analytics.%I ADD CONSTRAINT %I %s',storage_name,fk.conname,fk.definition);
    END LOOP;
    EXECUTE format('ALTER TABLE analytics.%I ADD COLUMN histogram_compact boolean NOT NULL DEFAULT false',storage_name);
    EXECUTE format('CREATE TRIGGER hourly_histogram_sparse_insert BEFORE INSERT ON analytics.%I FOR EACH ROW EXECUTE FUNCTION analytics.compact_schedule_histogram()',storage_name);
    EXECUTE format('INSERT INTO analytics.%I (%s) SELECT %s FROM analytics.%I',storage_name,column_list,column_list,legacy_name);

    EXECUTE format('CREATE VIEW analytics.%I AS SELECT %s FROM analytics.%I',relation_name,read_projection,storage_name);
    EXECUTE format('GRANT SELECT ON analytics.%I, analytics.%I TO atodotren_ingest_writer, atodotren_backup_reader',relation_name,storage_name);

    FOR item IN SELECT value FROM jsonb_array_elements(dependent_views) LOOP
      -- This operational view measures physical bytes, not the logical view.
      IF item->>'schema'='operations' AND item->>'name'='report_database_size' THEN
        item := jsonb_set(item,'{definition}',to_jsonb(replace(item->>'definition',
          quote_literal('analytics.'||relation_name),quote_literal('analytics.'||storage_name))));
      END IF;
      EXECUTE format('CREATE OR REPLACE VIEW %I.%I AS %s',item->>'schema',item->>'name',item->>'definition');
    END LOOP;

    -- Compare the original JSON representation, not just totals or selected
    -- metrics. Count equality plus EXCEPT ALL also detects missing duplicates.
    EXECUTE format('SELECT count(*) FROM analytics.%I',legacy_name) INTO source_count;
    EXECUTE format('SELECT count(*) FROM analytics.%I',relation_name) INTO restored_count;
    EXECUTE format('SELECT EXISTS (SELECT row_to_json(t)::text FROM analytics.%I t EXCEPT ALL SELECT row_to_json(t)::text FROM analytics.%I t)',legacy_name,relation_name) INTO mismatch;
    IF source_count<>restored_count OR mismatch THEN
      RAISE EXCEPTION 'Hourly reconstruction mismatch for %',relation_name;
    END IF;

    -- Only the writer uses the backing tables; all readers, including the
    -- daily checksum and public views, retain the original logical types.
    IF position('INSERT INTO analytics.'||relation_name||' (' IN recompute_definition)=0
      OR position('DELETE FROM analytics.'||relation_name||' WHERE' IN recompute_definition)=0 THEN
      RAISE EXCEPTION 'Unexpected hourly recompute contract for %',relation_name;
    END IF;
    recompute_definition := replace(recompute_definition,'INSERT INTO analytics.'||relation_name||' (',
      'INSERT INTO analytics.'||storage_name||' (');
    recompute_definition := replace(recompute_definition,'DELETE FROM analytics.'||relation_name||' WHERE',
      'DELETE FROM analytics.'||storage_name||' WHERE');
    EXECUTE format('DROP TABLE analytics.%I',legacy_name);
  END LOOP;
  EXECUTE recompute_definition;
END
$migration$;

-- Public and reporting views execute functions with the caller's ACL. Only
-- grant the pure decoder; private tables remain unavailable to both roles.
GRANT EXECUTE ON FUNCTION analytics.expand_schedule_histogram(integer[])
  TO atodotren_web_reader, atodotren_reporting_reader;
