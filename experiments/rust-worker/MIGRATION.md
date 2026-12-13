# Native worker / maintenance migration gates

This is an experimental branch, not a deployable service. Existing production TypeScript, PostgreSQL schema and deployment remain unchanged.

## Components and scope
- Native decoder, temporal matching and normalization: differential fixtures for trip updates, vehicles and service alerts, with exact operation/checksum comparison. Static index is supplied as a fixture; loading and cache invalidation still need a native implementation.
- SQLite spool: local capacity/expiry/duplicate/restart and bidirectional interoperability tests.
- Evidence SQL and keyset maintenance replay: actual migrated PostgreSQL schema. Full poll persistence and stream/release benchmarking have dedicated CI workflows. Check the latest CI before treating a component as verified.
- Maintenance replay is not the maintenance service: journey/state writes, checkpoint lifecycle and invalidation, canonical finalization, aggregates and retention remain to be integrated.

## Release blockers
- Wire acquisition, scheduling, network limits/retries, graceful shutdown, health reporting, spool/transaction coordination, static version lifecycle and production TLS/roles. Check required CLI and Docker/Compose contracts.
- Complete maintenance orchestration and validate resulting state, version tokens and aggregates against TypeScript with equivalent snapshots.
- Commit a reviewed dependency lockfile, check reproducible ARM64 builds and memory of long-lived services. Benchmark at least realistic normal and peak loads, including outage/recovery.
- Run a shadow replay on the Pi with isolated storage, compare RSS/PSS, CPU per poll, evidence and output equivalence. Exercise rollback before switching the production service. No live dual writes.
- Avoid changing the database schema just to port runtimes. Never extrapolate peak RSS reductions from isolated process runs to the combined worker and maintenance service.

CI uses synthetic deterministic fixtures and disposable local PostgreSQL only. Process CPU includes startup/serialization; streamed variants include digest overhead and retain only per-feed hashes. Actual Pi savings are not established by these tests.
