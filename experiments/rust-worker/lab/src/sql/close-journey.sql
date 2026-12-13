UPDATE core.journey SET lifecycle_status = 'closed', finalized_at = $3::text::timestamptz,
        revision = revision + 1, updated_at = clock_timestamp()
        WHERE service_date = $1::text::date AND id = $2::text::bigint