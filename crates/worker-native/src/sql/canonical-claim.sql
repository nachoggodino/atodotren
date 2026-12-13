UPDATE core.journey SET lifecycle_status = 'open', finalized_at = NULL,
          canonical_algorithm_version = $3::text, repair_version = $4::text::integer,
          repaired_at = CASE WHEN $4::text::integer > 0 THEN clock_timestamp() ELSE NULL END,
          repair_reason = CASE WHEN $4::text::integer > 0 THEN $5::text ELSE NULL END,
          start_time = $6::text,
          feed_version_id = CASE WHEN opportunity_source = 'static_timetable'
            THEN $9::text::bigint ELSE feed_version_id END,
          opportunity_source = CASE WHEN opportunity_source = 'static_timetable'
            THEN 'realtime_evidence' ELSE opportunity_source END,
          first_evidence_at = CASE WHEN opportunity_source = 'static_timetable' THEN $7::text::timestamptz ELSE first_evidence_at END,
          last_evidence_at = CASE WHEN opportunity_source = 'static_timetable' THEN $8::text::timestamptz ELSE last_evidence_at END,
          revision = revision + 1, updated_at = clock_timestamp()
        WHERE service_date = $1::text::date AND id = $2::text::bigint
