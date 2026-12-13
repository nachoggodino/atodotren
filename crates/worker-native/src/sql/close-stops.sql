
        UPDATE core.journey_stop SET
          evidence_status = CASE WHEN evidence_status = 'pending' THEN 'missing_evidence' ELSE evidence_status END,
          finalized_at = $3::text::timestamptz, updated_at = clock_timestamp()
        WHERE service_date = $1::text::date AND journey_id = $2::text::bigint
        RETURNING evidence_status::text