-- Preserve the exact h30-v1 array and all existing verification hashes.
-- A smaller TOAST tuple target makes PostgreSQL compress sparse 72-bin arrays
-- inline (or out of line when necessary), without changing the logical value.
-- PGLZ is available on PostgreSQL 16/18 without optional compression libraries.
-- Existing tuples are not rewritten here: avoid migration-time table bloat.
SET LOCAL ROLE atodotren_migration_admin;

ALTER TABLE analytics.daily_schedule_contribution SET (toast_tuple_target = 512);
ALTER TABLE analytics.daily_schedule_contribution ALTER COLUMN delay_histogram SET STORAGE EXTENDED;
ALTER TABLE analytics.daily_schedule_contribution ALTER COLUMN delay_histogram SET COMPRESSION pglz;

ALTER TABLE analytics.monthly_schedule_classification SET (toast_tuple_target = 512);
ALTER TABLE analytics.monthly_schedule_classification ALTER COLUMN delay_histogram SET STORAGE EXTENDED;
ALTER TABLE analytics.monthly_schedule_classification ALTER COLUMN delay_histogram SET COMPRESSION pglz;

ALTER TABLE analytics.monthly_stop_schedule SET (toast_tuple_target = 512);
ALTER TABLE analytics.monthly_stop_schedule ALTER COLUMN delay_histogram SET STORAGE EXTENDED;
ALTER TABLE analytics.monthly_stop_schedule ALTER COLUMN delay_histogram SET COMPRESSION pglz;

ALTER TABLE analytics.monthly_segment_schedule SET (toast_tuple_target = 512);
ALTER TABLE analytics.monthly_segment_schedule ALTER COLUMN delay_histogram SET STORAGE EXTENDED;
ALTER TABLE analytics.monthly_segment_schedule ALTER COLUMN delay_histogram SET COMPRESSION pglz;

ALTER TABLE analytics.monthly_journey_schedule SET (toast_tuple_target = 512);
ALTER TABLE analytics.monthly_journey_schedule ALTER COLUMN delay_histogram SET STORAGE EXTENDED;
ALTER TABLE analytics.monthly_journey_schedule ALTER COLUMN delay_histogram SET COMPRESSION pglz;
