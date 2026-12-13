SELECT DISTINCT date_trunc('month', finalization.service_date)::date::text AS calendar_month
    FROM operations.service_day_finalization AS finalization
    WHERE finalization.status = 'verified'
      AND finalization.aggregate_algorithm_version = $1
      AND date_trunc('month', finalization.service_date) + interval '1 month' <= $2::text::timestamptz
      AND NOT EXISTS (
        SELECT 1 FROM operations.month_seal AS seal
        WHERE seal.calendar_month = date_trunc('month', finalization.service_date)::date
          AND seal.aggregate_algorithm_version = $1
          AND seal.status = 'sealed'
      )
      AND NOT EXISTS (
        SELECT 1
        FROM operations.timetable_service_dates(
          date_trunc('month', finalization.service_date)::date,
          (date_trunc('month', finalization.service_date) + interval '1 month - 1 day')::date
        ) AS expected
        WHERE NOT EXISTS (
          SELECT 1 FROM operations.service_day_finalization AS expected_finalization
          WHERE expected_finalization.service_date = expected.service_date
            AND expected_finalization.aggregate_algorithm_version = $1
            AND expected_finalization.status = 'verified'
        )
      )
    ORDER BY calendar_month
    LIMIT $3::bigint
