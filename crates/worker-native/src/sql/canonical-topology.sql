SELECT row_to_json(q)::text FROM (
      SELECT version.network_id, network.timezone, route_map.line_id, pattern_map.branch_id,
        trip.direction_id, pattern_map.service_pattern_id,
        min(stop_time.arrival_seconds)::integer AS scheduled_start_seconds,
        max(stop_time.arrival_seconds)::integer AS scheduled_end_seconds,
        count(station_map.station_id)::text AS mapped_stops,
        count(*)::text AS arrival_stops, jsonb_agg(jsonb_build_array(
          stop_time.stop_sequence,trunc(extract(epoch from core.service_instant($3::text::date,stop_time.arrival_seconds,network.timezone))*1000)::bigint)
          ORDER BY stop_time.stop_sequence) AS topology
      FROM gtfs_static.trip AS trip
      JOIN gtfs_static.feed_version AS version ON version.id = trip.feed_version_id
      JOIN core.network AS network ON network.id = version.network_id
      JOIN gtfs_static.route_line_map AS route_map
        ON route_map.feed_version_id = trip.feed_version_id AND route_map.route_id = trip.route_id
      JOIN gtfs_static.trip_pattern_map AS pattern_map
        ON pattern_map.feed_version_id = trip.feed_version_id AND pattern_map.trip_id = trip.trip_id
      JOIN gtfs_static.stop_time AS stop_time
        ON stop_time.feed_version_id = trip.feed_version_id AND stop_time.trip_id = trip.trip_id
       AND stop_time.arrival_seconds IS NOT NULL
      LEFT JOIN gtfs_static.stop_station_map AS station_map
        ON station_map.feed_version_id = stop_time.feed_version_id AND station_map.stop_id = stop_time.stop_id
      WHERE trip.feed_version_id = $1::text::bigint AND trip.trip_id = $2::text
      GROUP BY version.network_id, network.timezone, route_map.line_id, pattern_map.branch_id,
        trip.direction_id, pattern_map.service_pattern_id
    ) q
