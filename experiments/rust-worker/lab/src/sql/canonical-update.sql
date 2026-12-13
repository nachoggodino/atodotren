UPDATE core.journey SET trip_relationship = $3::text, lifecycle_status = $4::text,
        first_evidence_at = LEAST(COALESCE(first_evidence_at, $5::text::timestamptz), $5::text::timestamptz),
        last_evidence_at = GREATEST(COALESCE(last_evidence_at, $6::text::timestamptz), $6::text::timestamptz),
        finalized_at = $7::text::timestamptz, canonical_algorithm_version = $8::text,
        start_date_source = $10::text, matching_method = $11::text, matching_version = $12::text,
        matching_confidence = $13::text::real, opportunity_source = 'realtime_evidence', start_time = $14::text,
        repair_version = GREATEST(repair_version, $9::text::integer),
        repaired_at = CASE WHEN $9::text::integer > 0 THEN COALESCE(repaired_at, clock_timestamp()) ELSE repaired_at END,
        revision = revision + 1, updated_at = clock_timestamp(), evidence_version = $15::text::bigint
      WHERE service_date = $1::text::date AND id = $2::text::bigint
