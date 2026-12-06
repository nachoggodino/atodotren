-- The compatibility views evaluate a pure aggregate in the reader's ACL.
-- Preserve prior read access without granting any mutation or transition routine.
SET LOCAL ROLE atodotren_migration_admin;

GRANT EXECUTE ON FUNCTION analytics.histogram_sum(integer[])
  TO atodotren_ingest_writer, atodotren_backup_reader;
