SELECT row_to_json(q)::text FROM (WITH versions AS (
      SELECT $4::bigint AS id, 'active'::text AS version_position
      UNION ALL
      SELECT $5::bigint, 'previous'::text WHERE $5::bigint IS NOT NULL
    ), selected AS MATERIALIZED (
      SELECT trip.feed_version_id, versions.version_position,
        trip.trip_id, trip.route_id, trip.service_id,
        COALESCE(first_stop.departure_seconds, first_stop.arrival_seconds) AS first_time_seconds,
        route_map.line_id::text, pattern_map.branch_id::text,
        pattern_map.service_pattern_id::text, trip.shape_id
      FROM versions
      JOIN gtfs_static.trip AS trip ON trip.feed_version_id = versions.id
      JOIN gtfs_static.trip_pattern_map AS pattern_map
        ON pattern_map.feed_version_id = trip.feed_version_id AND pattern_map.trip_id = trip.trip_id
      JOIN gtfs_static.route_line_map AS route_map
        ON route_map.feed_version_id = trip.feed_version_id AND route_map.route_id = trip.route_id
      JOIN gtfs_static.calendar_service AS service
        ON service.feed_version_id = trip.feed_version_id AND service.service_id = trip.service_id
      JOIN LATERAL (
        SELECT candidate.arrival_seconds, candidate.departure_seconds
        FROM gtfs_static.stop_time AS candidate
        WHERE candidate.feed_version_id = trip.feed_version_id AND candidate.trip_id = trip.trip_id
        ORDER BY candidate.stop_sequence
        LIMIT 1
      ) AS first_stop ON true
      WHERE trip.trip_id = ANY($1::text[]) OR EXISTS (
        SELECT 1 FROM unnest($2::text[], $3::integer[]) AS requested(route_id, first_seconds)
        WHERE requested.route_id = trip.route_id
          AND requested.first_seconds = COALESCE(first_stop.departure_seconds, first_stop.arrival_seconds)
      )
    )
    SELECT selected.feed_version_id::text, selected.version_position,
      selected.trip_id, selected.route_id, selected.service_id, selected.first_time_seconds,
      selected.line_id, selected.branch_id, selected.service_pattern_id, selected.shape_id,
      mapped.stops
    FROM selected
    JOIN LATERAL (
      SELECT jsonb_agg(jsonb_build_array(
        stop_time.stop_sequence, stop_time.stop_id, stop_map.station_id::text, stop_time.arrival_seconds
      ) ORDER BY stop_time.stop_sequence) AS stops
      FROM gtfs_static.stop_time AS stop_time
      JOIN gtfs_static.stop_station_map AS stop_map
        ON stop_map.feed_version_id = stop_time.feed_version_id AND stop_map.stop_id = stop_time.stop_id
      WHERE stop_time.feed_version_id = selected.feed_version_id AND stop_time.trip_id = selected.trip_id
    ) AS mapped ON mapped.stops IS NOT NULL
    ORDER BY selected.version_position, selected.trip_id) q
