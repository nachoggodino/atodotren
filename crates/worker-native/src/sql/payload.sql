INSERT INTO ingest.filtered_payload (
      captured_at, idempotency_key, feed_kind, feed_header_timestamp,
      content_checksum, codec_version, compressed_payload, uncompressed_bytes, entity_count
    ) VALUES ($1::text::timestamptz, $2::text, $3::text, $4::text::bigint, $5::text, $6::text, $7::text::bytea, $8::text::integer, $9::text::integer)
    ON CONFLICT (captured_at, idempotency_key) DO NOTHING
