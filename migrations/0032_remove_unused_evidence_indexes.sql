-- Production statistics showed no scans on these optional secondary indexes.
-- Keep both uniqueness constraints and the trip lookup used by canonicalization.
SET LOCAL ROLE atodotren_migration_admin;
DROP INDEX ingest.stop_evidence_key_captured_idx;
DROP INDEX ingest.stop_evidence_station_captured_idx;
