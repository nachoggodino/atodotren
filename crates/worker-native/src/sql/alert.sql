INSERT INTO ingest.service_alert (
      source_alert_id, feed_header_timestamp, captured_at, active_periods,
      cause, effect, header_text, description_text, url, content_checksum, is_active
    ) VALUES ($1::text, $2::text::bigint, $3::text::timestamptz, $4::text::jsonb, $5::text, $6::text, $7::text, $8::text, $9::text, $10::text, true)
    ON CONFLICT (source_alert_id) DO UPDATE SET
      feed_header_timestamp = EXCLUDED.feed_header_timestamp,
      captured_at = EXCLUDED.captured_at,
      active_periods = EXCLUDED.active_periods,
      cause = EXCLUDED.cause,
      effect = EXCLUDED.effect,
      header_text = EXCLUDED.header_text,
      description_text = EXCLUDED.description_text,
      url = EXCLUDED.url,
      content_checksum = EXCLUDED.content_checksum,
      is_active = true,
      updated_at = clock_timestamp()
    WHERE EXCLUDED.captured_at >= ingest.service_alert.captured_at
      AND ingest.service_alert.content_checksum IS DISTINCT FROM EXCLUDED.content_checksum
    RETURNING source_alert_id
