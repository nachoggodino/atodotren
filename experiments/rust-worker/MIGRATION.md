# Native worker / maintenance migration gates

This is an experimental branch, not a deployable service. Existing production TypeScript, PostgreSQL schema and deployment remain unchanged.

## Components and current scope
- Worker: decoder, temporal matching, native static version cache, normalization, real-schema persistence, compressed payload compatibility, SQLite spool and committed replay. Differential tests compare generated evidence and database rows against TypeScript. The finite HTTP polling loop uses loopback HTTP and a disposable local database; it is not a production daemon.
- Maintenance: version-aware journey discovery and canonical replay, checkpoint invalidation, stop writes, journey closure, creation/update/cancellation. The latest canonicalization comparison uses real Rust commits and a rollback-only TS oracle, so elapsed times are not directly comparable.
- New analytics integration: calls existing PostgreSQL functions for dirty daily aggregates, automatic service-day finalization, month selection and pilot retention. The finite scheduler preserves the Madrid civil-time window, retries until successful and UTC hourly pilot retention cadence. Check current CI before declaring these new pieces validated.
- New TLS transport: same Rustls stack as acquisition. The native `require` mode intentionally verifies public trust roots and the host name (unlike the legacy TS setting); `verify-full` uses an explicit PEM CA bundle. Both require TLS with no plaintext fallback. The connector is not wired to live services yet; local TLS certificate tests must pass.
- Manual repairs/rebuilds, GTFS static import, manual retention authorize/apply/acknowledgement and administrative commands remain with TypeScript. Do not silently route them through incomplete native implementations.

## Release blockers
- Wire the worker and maintenance daemons to their production environment config, TLS, reconnect/statement deadlines, signal-driven shutdown, operational health/alert semantics, heartbeat, existing CLI and Docker/Compose contracts. Verify runtime roles and database schema compatibility without changing production.
- Verify canonicalization error isolation, timetable opportunity claiming and evidence updates in longer, concurrent tests. Exercise real database outage and process interruption; use single-owner spool and commit before acknowledgement.
- Finish automatic analytics/retention and scheduler parity in CI. Verify finalized source and aggregate checksums before and after retention, including blocked/unverified inputs.
- Commit a reviewed dependency lockfile, check reproducible ARM64 builds and memory of long-lived services. Benchmark at least realistic normal and peak loads, including outage/recovery.
- Run a shadow replay on the Pi with isolated storage, compare RSS/PSS, CPU per poll, evidence and output equivalence. Exercise rollback before switching the production service. No live dual writes.
- Avoid changing the database schema just to port runtimes. Never extrapolate peak RSS reductions from isolated process runs to the combined worker and maintenance service.

CI uses synthetic deterministic fixtures and disposable local PostgreSQL only. Process CPU includes startup/serialization; streamed variants include digest overhead and retain only per-feed hashes. Actual Pi savings are not established by these tests.
