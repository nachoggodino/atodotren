-- One compact change token per resolved realtime journey. These tokens are
-- equality identifiers, not row counts or chronological sequence numbers.
-- The old worker continues to work while this schema is installed.
SET LOCAL ROLE atodotren_migration_admin;
SET LOCAL search_path = pg_catalog;

LOCK TABLE ingest.stop_evidence IN SHARE ROW EXCLUSIVE MODE;

CREATE SEQUENCE ingest.journey_evidence_token_seq AS bigint CACHE 32;
CREATE TABLE ingest.journey_evidence_version (
  service_date date NOT NULL,
  feed_version_id bigint NOT NULL,
  source_trip_id text NOT NULL,
  start_time text,
  version bigint NOT NULL DEFAULT nextval('ingest.journey_evidence_token_seq'),
  prefix_version bigint NOT NULL DEFAULT nextval('ingest.journey_evidence_token_seq'),
  last_capture timestamptz NOT NULL,
  last_id bigint NOT NULL,
  UNIQUE NULLS NOT DISTINCT (service_date,feed_version_id,source_trip_id,start_time)
);
ALTER SEQUENCE ingest.journey_evidence_token_seq OWNED BY ingest.journey_evidence_version.version;
ALTER TABLE core.journey ADD COLUMN evidence_version bigint;

INSERT INTO ingest.journey_evidence_version
  (service_date,feed_version_id,source_trip_id,start_time,last_capture,last_id)
SELECT DISTINCT ON (service_date,feed_version_id,source_trip_id,start_time)
  service_date,feed_version_id,source_trip_id,start_time,captured_at,id
FROM ingest.stop_evidence
WHERE service_date IS NOT NULL
ORDER BY service_date,feed_version_id,source_trip_id,start_time,captured_at DESC,id DESC;

-- The existing writer inserts at most 128 rows per statement. Group by
-- resolved journey and take exact tuple extrema, preserving late inserts.
CREATE FUNCTION ingest.advance_journey_evidence_version() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,ingest
AS $function$
BEGIN
  INSERT INTO ingest.journey_evidence_version AS v
    (service_date,feed_version_id,source_trip_id,start_time,last_capture,last_id)
  SELECT DISTINCT ON (service_date,feed_version_id,source_trip_id,start_time)
    service_date,feed_version_id,source_trip_id,start_time,captured_at,id
  FROM new_evidence WHERE service_date IS NOT NULL
  ORDER BY service_date,feed_version_id,source_trip_id,start_time,captured_at DESC,id DESC
  ON CONFLICT (service_date,feed_version_id,source_trip_id,start_time) DO UPDATE SET
    version=nextval('ingest.journey_evidence_token_seq'),
    prefix_version=CASE WHEN EXISTS(
      SELECT 1 FROM new_evidence n WHERE n.service_date=v.service_date
        AND n.feed_version_id=v.feed_version_id AND n.source_trip_id=v.source_trip_id
        AND n.start_time IS NOT DISTINCT FROM v.start_time
        AND (n.captured_at,n.id)<=(v.last_capture,v.last_id)
    ) THEN nextval('ingest.journey_evidence_token_seq') ELSE v.prefix_version END,
    last_capture=CASE WHEN (excluded.last_capture,excluded.last_id)>(v.last_capture,v.last_id)
      THEN excluded.last_capture ELSE v.last_capture END,
    last_id=CASE WHEN (excluded.last_capture,excluded.last_id)>(v.last_capture,v.last_id)
      THEN excluded.last_id ELSE v.last_id END;
  RETURN NULL;
END
$function$;

-- Mutations are exceptional, including service-date recovery. Mark BOTH the
-- previous and new resolved keys. The cursor is a conservative upper bound
-- after deletes or updates: a conservative miss is safe; a false hit is not.
CREATE FUNCTION ingest.invalidate_journey_evidence_version() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,ingest
AS $function$
DECLARE
  source_sql text;
BEGIN
  IF TG_OP='TRUNCATE' THEN
    UPDATE ingest.journey_evidence_version
    SET version=nextval('ingest.journey_evidence_token_seq'),
        prefix_version=nextval('ingest.journey_evidence_token_seq');
    RETURN NULL;
  END IF;
  source_sql := 'SELECT service_date,feed_version_id,source_trip_id,start_time,captured_at,id FROM old_evidence';
  IF TG_OP='UPDATE' THEN
    source_sql := source_sql || ' UNION ALL SELECT service_date,feed_version_id,source_trip_id,start_time,captured_at,id FROM new_evidence';
  END IF;
  EXECUTE $sql$
    INSERT INTO ingest.journey_evidence_version AS v
      (service_date,feed_version_id,source_trip_id,start_time,last_capture,last_id)
    SELECT DISTINCT ON (service_date,feed_version_id,source_trip_id,start_time)
      service_date,feed_version_id,source_trip_id,start_time,captured_at,id
    FROM ($sql$ || source_sql || $sql$) AS changed
    WHERE service_date IS NOT NULL
    ORDER BY service_date,feed_version_id,source_trip_id,start_time,captured_at DESC,id DESC
    ON CONFLICT (service_date,feed_version_id,source_trip_id,start_time) DO UPDATE SET
      version=nextval('ingest.journey_evidence_token_seq'),
      prefix_version=nextval('ingest.journey_evidence_token_seq'),
      last_capture=CASE WHEN (excluded.last_capture,excluded.last_id)>(v.last_capture,v.last_id)
        THEN excluded.last_capture ELSE v.last_capture END,
      last_id=CASE WHEN (excluded.last_capture,excluded.last_id)>(v.last_capture,v.last_id)
        THEN excluded.last_id ELSE v.last_id END
  $sql$;
  RETURN NULL;
END
$function$;

CREATE TRIGGER journey_evidence_version_insert AFTER INSERT ON ingest.stop_evidence
REFERENCING NEW TABLE AS new_evidence FOR EACH STATEMENT
EXECUTE FUNCTION ingest.advance_journey_evidence_version();
CREATE TRIGGER journey_evidence_version_update AFTER UPDATE ON ingest.stop_evidence
REFERENCING OLD TABLE AS old_evidence NEW TABLE AS new_evidence FOR EACH STATEMENT
EXECUTE FUNCTION ingest.invalidate_journey_evidence_version();
CREATE TRIGGER journey_evidence_version_delete AFTER DELETE ON ingest.stop_evidence
REFERENCING OLD TABLE AS old_evidence FOR EACH STATEMENT
EXECUTE FUNCTION ingest.invalidate_journey_evidence_version();
CREATE TRIGGER journey_evidence_version_truncate AFTER TRUNCATE ON ingest.stop_evidence
FOR EACH STATEMENT EXECUTE FUNCTION ingest.invalidate_journey_evidence_version();

REVOKE ALL ON ingest.journey_evidence_version FROM PUBLIC;
REVOKE ALL ON SEQUENCE ingest.journey_evidence_token_seq FROM PUBLIC;
REVOKE ALL ON FUNCTION ingest.advance_journey_evidence_version(),ingest.invalidate_journey_evidence_version() FROM PUBLIC;
GRANT SELECT ON ingest.journey_evidence_version TO atodotren_ingest_writer,atodotren_backup_reader;

-- Retention already owns the parent ACCESS EXCLUSIVE lock when dropping a
-- raw child. Remove only entries with no remaining raw rows in that same
-- transaction. Never extend raw retention for version bookkeeping.
DO $migration$
DECLARE
  definition text := pg_get_functiondef('operations.prune_pilot_ingest(timestamptz,text)'::regprocedure);
  anchor constant text := '  -- The local spool retains at most 48 hours.';
  cleanup constant text := $cleanup$
  IF EXISTS (SELECT 1 FROM unnest(dropped) AS name WHERE name LIKE 'stop_evidence_%') THEN
    WITH expired AS (
      SELECT v.ctid FROM ingest.journey_evidence_version v
      WHERE v.last_capture < as_of - interval '24 hours'
        AND NOT EXISTS (
          SELECT 1 FROM ingest.stop_evidence e
          WHERE e.service_date=v.service_date AND e.feed_version_id=v.feed_version_id
            AND e.source_trip_id=v.source_trip_id AND e.start_time IS NOT DISTINCT FROM v.start_time
        )
      ORDER BY v.service_date,v.feed_version_id,v.source_trip_id,v.start_time LIMIT 10000
    )
    DELETE FROM ingest.journey_evidence_version v USING expired WHERE v.ctid=expired.ctid;
  END IF;

  $cleanup$;
BEGIN
  IF position(anchor IN definition)=0 THEN
    RAISE EXCEPTION 'Unexpected raw retention function contract';
  END IF;
  EXECUTE replace(definition,anchor,cleanup||anchor);
END
$migration$;
