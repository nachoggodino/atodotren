INSERT INTO ingest.quarantined_entity (
      captured_at, idempotency_key, feed_kind, feed_header_timestamp,
      entity_id, trip_id, route_id, stop_id, reason_code, diagnostic_fields
    ) VALUES ($1::text::timestamptz, $2::text, $3::text, $4::text::bigint, $5::text, $6::text, $7::text, $8::text, $9::text, $10::text::jsonb)
    ON CONFLICT (captured_at, idempotency_key) DO NOTHING
