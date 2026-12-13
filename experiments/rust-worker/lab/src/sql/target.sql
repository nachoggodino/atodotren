INSERT INTO ingest.service_alert_target (
        source_alert_id, target_order, feed_version_id, route_id, line_id,
        stop_id, station_id, trip_id
      ) VALUES ($1::text, $2::text::integer, $3::text::bigint, $4::text, $5::text::bigint, $6::text, $7::text::bigint, $8::text)
