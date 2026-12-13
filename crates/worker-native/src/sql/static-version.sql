SELECT row_to_json(q)::text FROM (SELECT id::text AS active_feed_version_id,
      previous_feed_version_id::text AS previous_feed_version_id
    FROM gtfs_static.current_feed_version
    WHERE network_slug = 'madrid') q
