-- Test-only adapters for pre-0033 schemas. Never install in production.
-- Preserve the historical text representation and constraints while the current
-- worker exercises the frozen migration inventory.
CREATE FUNCTION ingest.sha256_from_hex(text) RETURNS text LANGUAGE sql IMMUTABLE STRICT AS 'SELECT $1';
CREATE FUNCTION ingest.sha256_to_hex(text) RETURNS text LANGUAGE sql IMMUTABLE STRICT AS 'SELECT $1';
CREATE FUNCTION ingest.evidence_key_from_text(text) RETURNS text LANGUAGE sql IMMUTABLE STRICT AS 'SELECT $1';
CREATE DOMAIN ingest.evidence_feed_kind AS text;
CREATE DOMAIN ingest.evidence_matching_method AS text;
CREATE DOMAIN ingest.evidence_classification AS text;
