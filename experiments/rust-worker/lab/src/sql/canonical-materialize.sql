INSERT INTO core.journey_stop (
        service_date, journey_id, stop_sequence, station_id, feed_version_id, source_trip_id,
        source_stop_id, scheduled_arrival_seconds, scheduled_arrival_at, matching_method,
        matching_version, canonical_algorithm_version, repair_version, repaired_at
      )
      SELECT $1::text::date, $2::text::bigint, stop_time.stop_sequence, station_map.station_id,
        stop_time.feed_version_id, stop_time.trip_id, stop_time.stop_id, stop_time.arrival_seconds,
        core.service_instant($1::text::date, stop_time.arrival_seconds, $5::text), $6::text, $7::text, $8::text, $9::text::integer,
        CASE WHEN $9::text::integer > 0 THEN clock_timestamp() ELSE NULL END
      FROM gtfs_static.stop_time AS stop_time
      JOIN gtfs_static.stop_station_map AS station_map
        ON station_map.feed_version_id = stop_time.feed_version_id AND station_map.stop_id = stop_time.stop_id
      WHERE stop_time.feed_version_id = $3::text::bigint AND stop_time.trip_id = $4::text
        AND stop_time.arrival_seconds IS NOT NULL
      ON CONFLICT (service_date, journey_id, stop_sequence) DO NOTHING
