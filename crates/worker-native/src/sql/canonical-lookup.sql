SELECT row_to_json(q)::text FROM (
      SELECT id, finalized_at, repair_version, canonical_algorithm_version, opportunity_source
      FROM core.journey
      WHERE service_date = $1::text::date AND network_id = $2::text::bigint AND source_trip_id = $4::text
        AND (
          (feed_version_id = $3::text::bigint AND start_time IS NOT DISTINCT FROM $5::text)
          OR (
            opportunity_source = 'static_timetable'
            AND line_id = $6::text::bigint AND branch_id = $7::text::bigint AND direction IS NOT DISTINCT FROM $8::text::smallint
            AND service_pattern_id = $9::text::bigint AND scheduled_start_seconds = $10::text::integer
            AND scheduled_end_seconds = $11::text::integer
          )
        )
      ORDER BY (feed_version_id = $3::text::bigint AND start_time IS NOT DISTINCT FROM $5::text) DESC,
        (opportunity_source = 'static_timetable') DESC
      LIMIT 1
      FOR UPDATE
    ) q
