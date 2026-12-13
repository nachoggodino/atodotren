# Phases 2–4 — isolated native worker research

No production files or deployable containers are changed. This does not constitute a replacement worker.

- Pipeline: actual GTFS-Realtime protobuf trip-update snapshots from the existing bindings. Native Prost decode, unique exact matching, provided and inferred dates, cancellation/skips, evidence keys and SHA-256, full normalized batch digest parity. Separate DST/extended-hour checks. Unsupported: vehicle/alert decoding, invalid input handling, fallback matching, arrival-time quality anomalies, static index loading and full date-inference rules. TypeScript formatter-cache variant isolates an allocation optimization. 120 consecutive feed passes are a short in-process stress test, not a 24h soak.
- Durable: production TypeScript OutageSpool versus native SQLite schema subset, queue duplicates, clean restart, rollback, replay, commit-before-ack retry, temporary PostgreSQL ledger with primary-key idempotency. Not production persistBatch or evidence SQL, no capacity shedding/expiry or actual abrupt power loss. Database credentials are disposable local CI-only constants.
- Maintenance: production canonical stop reducer versus native state reduction, all state fields, stale/duplicate counts, unresolved stops and cancellation semantics. Does not include database paging, provenance, checkpoint cache, finalization, aggregation or retention.

Three independent processes per scenario with rotating order, native release compilation, process CPU/RSS and wall time. PostgreSQL CPU excluded. Both architectures use hosted runners, not Raspberry Pi. Cargo dependencies are resolved by CI and the resulting lockfile is retained as an artifact.
