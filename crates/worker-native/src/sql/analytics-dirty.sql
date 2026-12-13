SELECT service_date::text
    FROM analytics.dirty_scope
    WHERE family = 'daily'
    ORDER BY dirty_since, service_date
    LIMIT $1::bigint
