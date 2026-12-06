-- Public hourly views invoke the aggregate with the querying user's function ACL.
-- Grant only the pure histogram aggregate, not analytics schema USAGE, table
-- access, the transition function, or any other analytics routine.
SET LOCAL ROLE atodotren_migration_admin;

GRANT EXECUTE ON FUNCTION analytics.histogram_sum(integer[]) TO atodotren_web_reader;
