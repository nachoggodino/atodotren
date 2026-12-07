-- Store existing SHA-256 values as 32 bytes instead of 64 hex characters.
-- evidence_key is the deterministic hash of the same original identity string.
-- Hex remains the canonical interface for provenance and legacy partition checksums.
-- Compact closed categorical sets in the same table rewrite; open GTFS values remain text.
SET LOCAL ROLE atodotren_migration_admin;

CREATE FUNCTION ingest.sha256_from_hex(value text) RETURNS bytea
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
AS $$ SELECT pg_catalog.decode(value, 'hex') $$;
CREATE FUNCTION ingest.sha256_to_hex(value bytea) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
AS $$ SELECT pg_catalog.encode(value, 'hex') $$;
CREATE FUNCTION ingest.evidence_key_from_text(value text) RETURNS bytea
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
AS $$ SELECT pg_catalog.sha256(pg_catalog.convert_to(value, 'UTF8')) $$;
REVOKE ALL ON FUNCTION ingest.sha256_from_hex(text), ingest.sha256_to_hex(bytea),
  ingest.evidence_key_from_text(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ingest.sha256_from_hex(text), ingest.sha256_to_hex(bytea),
  ingest.evidence_key_from_text(text) TO atodotren_ingest_writer;

CREATE TYPE ingest.evidence_feed_kind AS ENUM ('trip_updates', 'vehicle_positions');
CREATE TYPE ingest.evidence_date_source AS ENUM ('provided', 'inferred', 'missing');
CREATE TYPE ingest.evidence_matching_method AS ENUM (
  'active-exact-trip', 'previous-exact-trip', 'active-unique-fallback', 'previous-unique-fallback'
);
CREATE TYPE ingest.evidence_classification AS ENUM (
  'reported_prediction', 'trip_cancellation', 'stop_skipped', 'observed_presence'
);

ALTER TABLE ingest.stop_evidence
  DROP CONSTRAINT stop_evidence_feed_kind_check,
  DROP CONSTRAINT stop_evidence_start_date_source_check,
  DROP CONSTRAINT stop_evidence_matching_method_check,
  DROP CONSTRAINT stop_evidence_evidence_classification_check,
  DROP CONSTRAINT stop_evidence_check,
  DROP CONSTRAINT stop_evidence_check1,
  ALTER COLUMN feed_kind TYPE ingest.evidence_feed_kind USING feed_kind::ingest.evidence_feed_kind,
  ALTER COLUMN start_date_source TYPE ingest.evidence_date_source USING start_date_source::ingest.evidence_date_source,
  ALTER COLUMN matching_method TYPE ingest.evidence_matching_method USING matching_method::ingest.evidence_matching_method,
  ALTER COLUMN evidence_classification TYPE ingest.evidence_classification USING evidence_classification::ingest.evidence_classification,
  DROP CONSTRAINT stop_evidence_idempotency_key_check,
  DROP CONSTRAINT stop_evidence_evidence_checksum_check,
  DROP CONSTRAINT stop_evidence_evidence_key_check,
  ALTER COLUMN idempotency_key TYPE bytea USING ingest.sha256_from_hex(idempotency_key),
  ALTER COLUMN evidence_checksum TYPE bytea USING ingest.sha256_from_hex(evidence_checksum),
  ALTER COLUMN evidence_key TYPE bytea USING ingest.evidence_key_from_text(evidence_key),
  ADD CONSTRAINT stop_evidence_idempotency_key_check CHECK (octet_length(idempotency_key)=32),
  ADD CONSTRAINT stop_evidence_evidence_checksum_check CHECK (octet_length(evidence_checksum)=32),
  ADD CONSTRAINT stop_evidence_evidence_key_check CHECK (octet_length(evidence_key)=32),
  ADD CONSTRAINT stop_evidence_arrival_or_status_check CHECK (
    renfe_arrival_time IS NOT NULL OR renfe_arrival_delay IS NOT NULL
    OR evidence_classification IN ('trip_cancellation', 'stop_skipped', 'observed_presence')
  ),
  ADD CONSTRAINT stop_evidence_shape_check CHECK (
    (evidence_classification = 'trip_cancellation' AND stop_id IS NULL AND stop_sequence IS NULL AND station_id IS NULL)
    OR
    (evidence_classification <> 'trip_cancellation' AND stop_id IS NOT NULL AND stop_sequence IS NOT NULL AND station_id IS NOT NULL)
  );

ALTER TABLE ingest.evidence_state
  DROP CONSTRAINT evidence_state_evidence_checksum_check,
  DROP CONSTRAINT evidence_state_last_idempotency_key_check,
  DROP CONSTRAINT evidence_state_evidence_key_check,
  ALTER COLUMN evidence_checksum TYPE bytea USING ingest.sha256_from_hex(evidence_checksum),
  ALTER COLUMN last_idempotency_key TYPE bytea USING ingest.sha256_from_hex(last_idempotency_key),
  ALTER COLUMN evidence_key TYPE bytea USING ingest.evidence_key_from_text(evidence_key),
  ADD CONSTRAINT evidence_state_evidence_checksum_check CHECK (octet_length(evidence_checksum)=32),
  ADD CONSTRAINT evidence_state_last_idempotency_key_check CHECK (octet_length(last_idempotency_key)=32),
  ADD CONSTRAINT evidence_state_evidence_key_check CHECK (octet_length(evidence_key)=32);

CREATE OR REPLACE FUNCTION operations.partition_signature(retention_family text, target_date date)
RETURNS TABLE(source_rows bigint, source_checksum text, partition_names text[])
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, operations, analytics, core, ingest
AS $function$
DECLARE
  schema_name text;
  parent_name text;
  child_name text;
  second_child text;
  checksum_sql text;
BEGIN
  IF retention_family = 'canonical_detail' THEN
    child_name := 'journey_stop_' || to_char(target_date, 'YYYYMMDD');
    second_child := 'journey_' || to_char(target_date, 'YYYYMMDD');
    IF to_regclass(format('%I.%I', 'core', child_name)) IS NULL
      OR to_regclass(format('%I.%I', 'core', second_child)) IS NULL THEN
      RAISE EXCEPTION 'Canonical retention partitions do not exist for %', target_date;
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_inherits i
      JOIN pg_class child ON child.oid = i.inhrelid
      JOIN pg_class parent ON parent.oid = i.inhparent
      JOIN pg_namespace ns ON ns.oid = child.relnamespace
      WHERE ns.nspname = 'core' AND child.relname = child_name AND parent.relname = 'journey_stop'
    ) OR NOT EXISTS (
      SELECT 1 FROM pg_inherits i
      JOIN pg_class child ON child.oid = i.inhrelid
      JOIN pg_class parent ON parent.oid = i.inhparent
      JOIN pg_namespace ns ON ns.oid = child.relnamespace
      WHERE ns.nspname = 'core' AND child.relname = second_child AND parent.relname = 'journey'
    ) THEN RAISE EXCEPTION 'Canonical retention target is not the expected partition pair'; END IF;
    EXECUTE format('SELECT (SELECT count(*) FROM core.%I) + (SELECT count(*) FROM core.%I)', child_name, second_child)
      INTO source_rows;
    source_checksum := analytics.canonical_source_checksum(target_date);
    partition_names := ARRAY['core.' || child_name, 'core.' || second_child];
    RETURN NEXT;
    RETURN;
  END IF;

  CASE retention_family
    WHEN 'filtered_payload' THEN schema_name := 'ingest'; parent_name := 'filtered_payload';
    WHEN 'stop_evidence' THEN schema_name := 'ingest'; parent_name := 'stop_evidence';
    WHEN 'poll_run' THEN schema_name := 'ingest'; parent_name := 'poll_run';
    WHEN 'quarantined_entity' THEN schema_name := 'ingest'; parent_name := 'quarantined_entity';
    ELSE RAISE EXCEPTION 'Unknown retention family %', retention_family;
  END CASE;
  child_name := parent_name || '_' || to_char(target_date, 'YYYYMMDD');
  IF to_regclass(format('%I.%I', schema_name, child_name)) IS NULL OR NOT EXISTS (
    SELECT 1 FROM pg_inherits i
    JOIN pg_class child ON child.oid = i.inhrelid
    JOIN pg_class parent ON parent.oid = i.inhparent
    JOIN pg_namespace child_ns ON child_ns.oid = child.relnamespace
    JOIN pg_namespace parent_ns ON parent_ns.oid = parent.relnamespace
    WHERE child_ns.nspname = schema_name AND parent_ns.nspname = schema_name
      AND child.relname = child_name AND parent.relname = parent_name
  ) THEN RAISE EXCEPTION 'Retention target is not an expected % partition for %', retention_family, target_date; END IF;

  IF retention_family = 'filtered_payload' THEN
    checksum_sql := format($sql$
      SELECT count(*)::bigint,
        encode(sha256(convert_to(COALESCE(string_agg(idempotency_key || ':' || content_checksum, E'\n' ORDER BY idempotency_key), ''), 'UTF8')), 'hex')
      FROM %I.%I$sql$, schema_name, child_name);
  ELSIF retention_family = 'stop_evidence' THEN
    checksum_sql := format($sql$
      SELECT count(*)::bigint,
        encode(sha256(convert_to(COALESCE(string_agg(encode(idempotency_key, 'hex') || ':' || encode(evidence_checksum, 'hex'), E'\n' ORDER BY encode(idempotency_key, 'hex')), ''), 'UTF8')), 'hex')
      FROM %I.%I$sql$, schema_name, child_name);
  ELSIF retention_family = 'poll_run' THEN
    checksum_sql := format($sql$
      SELECT count(*)::bigint,
        encode(sha256(convert_to(COALESCE(string_agg(idempotency_key || ':' || result_class || ':' || matched_madrid_count || ':' || unmatched_count || ':' || invalid_count, E'\n' ORDER BY idempotency_key), ''), 'UTF8')), 'hex')
      FROM %I.%I$sql$, schema_name, child_name);
  ELSE
    checksum_sql := format($sql$
      SELECT count(*)::bigint,
        encode(sha256(convert_to(COALESCE(string_agg(idempotency_key || ':' || reason_code, E'\n' ORDER BY idempotency_key), ''), 'UTF8')), 'hex')
      FROM %I.%I$sql$, schema_name, child_name);
  END IF;
  EXECUTE checksum_sql INTO source_rows, source_checksum;
  partition_names := ARRAY[schema_name || '.' || child_name];
  RETURN NEXT;
END
$function$;
