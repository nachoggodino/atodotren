WITH inserted AS (
        INSERT INTO core.journey (
          service_date, network_id, feed_version_id, source_trip_id, start_time, start_date_source,
          line_id, branch_id, direction, service_pattern_id, scheduled_start_seconds,
          scheduled_end_seconds, scheduled_start_at, scheduled_end_at, trip_relationship,
          matching_method, matching_version, matching_confidence, canonical_algorithm_version,
          first_evidence_at, last_evidence_at
        ) VALUES (
          $1::text::date, $2::text::bigint, $3::text::bigint, $4::text, $5::text, $6::text, $7::text::bigint, $8::text::bigint, $9::text::smallint, $10::text::bigint, $11::text::integer, $12::text::integer,
          core.service_instant($1::text::date, $11::text::integer, $13::text), core.service_instant($1::text::date, $12::text::integer, $13::text),
          $14::text, $15::text, $16::text, $17::text::real, $18::text, $19::text::timestamptz, $20::text::timestamptz
        ) RETURNING id, finalized_at, repair_version, canonical_algorithm_version, opportunity_source
      ) SELECT row_to_json(inserted)::text FROM inserted
