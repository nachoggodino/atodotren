SELECT row_to_json(q)::text FROM (WITH versions AS (
      SELECT $3::bigint AS id, 0 AS preference
      UNION ALL
      SELECT $4::bigint, 1 WHERE $4::bigint IS NOT NULL
    ), targets AS (
      SELECT 'route'::text AS kind, mapping.route_id AS source_id,
        mapping.feed_version_id::text, mapping.line_id::text AS stable_id, versions.preference
      FROM versions JOIN gtfs_static.route_line_map AS mapping ON mapping.feed_version_id = versions.id
      WHERE mapping.route_id = ANY($1::text[])
      UNION ALL
      SELECT 'stop', mapping.stop_id, mapping.feed_version_id::text,
        mapping.station_id::text, versions.preference
      FROM versions JOIN gtfs_static.stop_station_map AS mapping ON mapping.feed_version_id = versions.id
      WHERE mapping.stop_id = ANY($2::text[])
    )
    SELECT DISTINCT ON (kind, source_id) kind, source_id, feed_version_id, stable_id
    FROM targets ORDER BY kind, source_id, preference) q
