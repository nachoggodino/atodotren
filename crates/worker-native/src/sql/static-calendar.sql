SELECT row_to_json(q)::text FROM (SELECT service.feed_version_id::text, service.service_id,
      service.start_date::text, service.end_date::text,
      service.monday, service.tuesday, service.wednesday, service.thursday,
      service.friday, service.saturday, service.sunday,
      COALESCE(exceptions.values, '{}'::jsonb) AS exceptions
    FROM unnest($1::bigint[], $2::text[]) AS requested(feed_version_id, service_id)
    JOIN gtfs_static.calendar_service AS service
      ON service.feed_version_id = requested.feed_version_id AND service.service_id = requested.service_id
    LEFT JOIN LATERAL (
      SELECT jsonb_object_agg(exception.service_date::text, exception.exception_type) AS values
      FROM gtfs_static.calendar_exception AS exception
      WHERE exception.feed_version_id = service.feed_version_id AND exception.service_id = service.service_id
    ) AS exceptions ON true) q
