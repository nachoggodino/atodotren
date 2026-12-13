SELECT DISTINCT expected.service_date::text AS service_date
    FROM operations.timetable_service_dates(
      (($2::text::timestamptz AT TIME ZONE 'Europe/Madrid')::date - 35),
      (($2::text::timestamptz AT TIME ZONE 'Europe/Madrid')::date - 1)
    ) AS expected
    WHERE NOT EXISTS (
        SELECT 1 FROM operations.service_day_finalization AS finalization
        WHERE finalization.service_date = expected.service_date
          AND finalization.aggregate_algorithm_version = $1
          AND finalization.status = 'verified'
    )
    ORDER BY service_date
    LIMIT $3::bigint
