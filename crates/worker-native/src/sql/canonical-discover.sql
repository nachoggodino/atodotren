SELECT row_to_json(q)::text FROM (SELECT v.feed_version_id,v.source_trip_id,v.service_date::text,v.start_time
        FROM ingest.journey_evidence_version v
        WHERE ($1::text::date IS NULL OR v.service_date=$1::text::date)
          AND (NOT EXISTS (
            SELECT 1 FROM core.journey j WHERE j.service_date=v.service_date
              AND j.feed_version_id=v.feed_version_id AND j.source_trip_id=v.source_trip_id
              AND j.start_time IS NOT DISTINCT FROM v.start_time
          ) OR EXISTS (
            SELECT 1 FROM core.journey j WHERE j.service_date=v.service_date
              AND j.feed_version_id=v.feed_version_id AND j.source_trip_id=v.source_trip_id
              AND j.start_time IS NOT DISTINCT FROM v.start_time
              AND (j.opportunity_source='static_timetable' OR
                (j.finalized_at IS NULL AND j.evidence_version IS DISTINCT FROM v.version))
          ))
          AND EXISTS (
            SELECT 1 FROM ingest.stop_evidence e WHERE e.service_date=v.service_date
              AND e.feed_version_id=v.feed_version_id AND e.source_trip_id=v.source_trip_id
              AND e.start_time IS NOT DISTINCT FROM v.start_time
          )
        ORDER BY v.service_date,v.feed_version_id,v.source_trip_id,v.start_time LIMIT $2::text::bigint) q
