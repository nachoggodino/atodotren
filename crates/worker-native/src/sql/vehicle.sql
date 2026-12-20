INSERT INTO ingest.live_vehicle_state (
      state_key, feed_version_id, source_trip_id, service_date, start_time,
      line_id, branch_id, service_pattern_id, vehicle_id, entity_id,
      latitude, longitude, bearing, speed, current_stop_sequence, current_stop_id,
      current_station_id, current_status, latest_stop_delay, vehicle_timestamp,
      feed_header_timestamp, captured_at, shape_id, projection_input,
      projection_confidence, content_checksum, reported_platform_code, reported_platform_captured_at
    ) VALUES (
      $1::text, $2::text::bigint, $3::text, $4::text::date, $5::text, $6::text::bigint, $7::text::bigint, $8::text::bigint, $9::text, $10::text,
      $11::text::double precision, $12::text::double precision, $13::text::real, $14::text::real, $15::text::integer, $16::text, $17::text::bigint, $18::text, $19::text::integer, $20::text::bigint,
      $21::text::bigint, $22::text::timestamptz, $23::text, $24::text, $25::text::real, $26::text, $27::text, CASE WHEN $27::text IS NOT NULL THEN $22::text::timestamptz END
    )
    ON CONFLICT (state_key) DO UPDATE SET
      feed_version_id = EXCLUDED.feed_version_id,
      source_trip_id = EXCLUDED.source_trip_id,
      service_date = EXCLUDED.service_date,
      start_time = EXCLUDED.start_time,
      line_id = EXCLUDED.line_id,
      branch_id = EXCLUDED.branch_id,
      service_pattern_id = EXCLUDED.service_pattern_id,
      vehicle_id = EXCLUDED.vehicle_id,
      entity_id = EXCLUDED.entity_id,
      latitude = EXCLUDED.latitude,
      longitude = EXCLUDED.longitude,
      bearing = EXCLUDED.bearing,
      speed = EXCLUDED.speed,
      current_stop_sequence = EXCLUDED.current_stop_sequence,
      current_stop_id = EXCLUDED.current_stop_id,
      current_station_id = EXCLUDED.current_station_id,
      current_status = EXCLUDED.current_status,
      latest_stop_delay = COALESCE(EXCLUDED.latest_stop_delay, ingest.live_vehicle_state.latest_stop_delay),
      vehicle_timestamp = EXCLUDED.vehicle_timestamp,
      feed_header_timestamp = EXCLUDED.feed_header_timestamp,
      captured_at = EXCLUDED.captured_at,
      shape_id = EXCLUDED.shape_id,
      projection_input = EXCLUDED.projection_input,
      projection_confidence = EXCLUDED.projection_confidence,
      content_checksum = EXCLUDED.content_checksum,
      reported_platform_code = EXCLUDED.reported_platform_code,
      reported_platform_captured_at = EXCLUDED.reported_platform_captured_at
    WHERE EXCLUDED.captured_at >= ingest.live_vehicle_state.captured_at
    RETURNING state_key
