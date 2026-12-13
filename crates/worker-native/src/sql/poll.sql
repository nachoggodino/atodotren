INSERT INTO ingest.poll_run (
      captured_at, idempotency_key, feed_kind, started_at, completed_at,
      feed_header_timestamp, http_status, result_class, response_bytes, entity_total,
      matched_madrid_count, non_madrid_count, unmatched_count, invalid_count,
      evidence_changed_count, evidence_repeated_count,
      response_duration_ms, persistence_duration_ms, error_code
    ) VALUES (
      $1::text::timestamptz, $2::text, $3::text, $4::text::timestamptz, $5::text::timestamptz, $6::text::bigint, $7::text::integer, $8::text, $9::text::bigint, $10::text::integer,
      $11::text::integer, $12::text::integer, $13::text::integer, $14::text::integer, $15::text::integer, $16::text::integer, $17::text::integer, $18::text::integer, $19::text
    ) ON CONFLICT (captured_at, idempotency_key) DO NOTHING
