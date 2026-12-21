-- Optional Ko-fi storage. Run once as database owner, separately from train migrations.
BEGIN;
CREATE ROLE atodotren_support LOGIN NOINHERIT;
CREATE SCHEMA support;
REVOKE ALL ON SCHEMA support FROM PUBLIC;
CREATE TABLE support.contributions (
  payment_hash bytea PRIMARY KEY CHECK (octet_length(payment_hash) = 32),
  month_start date NOT NULL CHECK (extract(day FROM month_start) = 1),
  cents integer NOT NULL CHECK (cents > 0)
);
CREATE VIEW support.current_total AS
SELECT coalesce(sum(cents), 0) AS cents
FROM support.contributions
WHERE month_start = date_trunc('month', CURRENT_TIMESTAMP AT TIME ZONE 'Europe/Madrid')::date;
GRANT USAGE ON SCHEMA support TO atodotren_support;
GRANT INSERT ON support.contributions TO atodotren_support;
GRANT SELECT ON support.current_total TO atodotren_support;
COMMIT;
