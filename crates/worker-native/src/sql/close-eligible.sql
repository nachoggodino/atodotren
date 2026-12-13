
      SELECT j.service_date::text, j.id::text FROM core.journey j
      WHERE j.finalized_at IS NULL AND j.scheduled_end_at + make_interval(secs => $1::integer) <= $2::text::timestamptz
        AND ($3::text::date IS NULL OR j.service_date = $3::text::date)
        AND NOT EXISTS (
          SELECT 1 FROM ingest.stop_evidence e
          WHERE e.service_date=j.service_date AND e.feed_version_id=j.feed_version_id
            AND e.source_trip_id=j.source_trip_id AND e.start_time IS NOT DISTINCT FROM j.start_time
            AND (j.last_evidence_at IS NULL OR e.captured_at > j.last_evidence_at)
        )
        AND NOT EXISTS (
          SELECT 1 FROM ingest.journey_evidence_version v
          WHERE v.service_date=j.service_date AND v.feed_version_id=j.feed_version_id
            AND v.source_trip_id=j.source_trip_id AND v.start_time IS NOT DISTINCT FROM j.start_time
            AND v.version IS DISTINCT FROM j.evidence_version
            AND EXISTS (SELECT 1 FROM ingest.stop_evidence e
              WHERE e.service_date=v.service_date AND e.feed_version_id=v.feed_version_id
                AND e.source_trip_id=v.source_trip_id AND e.start_time IS NOT DISTINCT FROM v.start_time)
        )
      ORDER BY j.scheduled_end_at, j.id FOR UPDATE OF j SKIP LOCKED LIMIT $4
    