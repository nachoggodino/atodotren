# Native worker / maintenance migration gates

This is an experimental branch, not a deployable service. Existing production TypeScript, PostgreSQL schema and deployment remain unchanged.

## Components and current scope
- Worker: decoder, temporal matching, native static version cache, normalization, real-schema persistence, compressed payload compatibility, SQLite spool and committed replay. Differential tests compare generated evidence and database rows against TypeScript. The finite HTTP polling loop and continuous `ingest` command use loopback HTTP and a disposable local database. The audit includes TCP disconnect/replay, heartbeat and SIGTERM tests. Neither native service can target production yet.
- Maintenance: version-aware journey discovery and canonical replay, checkpoint invalidation, stop writes, journey closure, creation/update/cancellation. Canonicalization now uses prepared statements reused within each batch. Independent real-commit oracle CI passed on AMD64 and ARM64 (49150923745), with identical reports and durable states. ARM64 create TS 1668.34 ms / 680 ms CPU / 103.48 MiB vs Rust 1348.96 / 80 / 8.47; update 1243.61 / 670 / 103.56 vs 878.25 / 80 / 8.54.
- New analytics integration: calls existing PostgreSQL functions for dirty daily aggregates, automatic service-day finalization, month selection and pilot retention. The finite scheduler preserves the Madrid civil-time window, retries until successful and UTC hourly pilot retention cadence. Check current CI before declaring these new pieces validated.
- New TLS transport: same Rustls stack as acquisition. The native `require` mode intentionally verifies public trust roots and the host name (unlike the legacy TS setting); `verify-full` uses an explicit PEM CA bundle. Both require TLS with no plaintext fallback. The TLS connector has passed local certificate tests and is wired to audit-only continuous services. Compatibility with Neon still requires validation.
- Manual repairs/rebuilds, GTFS static import, manual retention authorize/apply/acknowledgement and administrative commands remain with TypeScript. Do not silently route them through incomplete native implementations.

- Experimental runtime image: native Ubuntu 24.04 CI build, non-root UID 1000, no Node.js, no production Compose changes. `Cargo.lock` is committed; packaging passed before SMTP was added. Locked builds must pass again with the updated dependency graph.
- Notification episode tracking has a differential audit against the PostgreSQL-backed TypeScript tracker using mock transports. The loop now observes the same heartbeat, matching, malformed, spool, stale and persistence incidents as the TS worker with persisted episodes and no real transport configured. SMTP local delivery and mandatory STARTTLS downgrade rejection passed in both architectures. Real SMTP TLS/authenticated provider compatibility and end-to-end notification behavior remain release gates. Telegram delivery stays in the existing independent `telegram-ops` service, consuming persisted incident episodes.

- Concurrent resource soak: 60 cycles of 120 trains with both worker and maintenance running, using independent disposable databases per runtime. Sampled RSS/PSS and CPU are process-only; PostgreSQL and the harness are excluded. ARM64 baseline passed: combined stable RSS 260.18 → 25.24 MiB, stable PSS 186.66 → 18.71 MiB, sampled CPU 7760 → 5240 ms. Maintenance performed 31 TS vs 28 Rust cycles, so CPU totals are not per-operation comparisons. Both persisted 180 polls, 21720 evidence rows, 120 journeys and 1560 stops. Extended ARM64 300-cycle case passed: stable combined RSS 327.07 → 25.36 MiB, PSS 253.55 → 18.38 MiB, CPU 11300 → 10590 ms, 151 maintenance cycles each, 108120 evidence rows. Rust early/late RSS 25.36 → 25.36 MiB. Peak ARM64 480-train case passed after fixing the drain predicate (run 49118542437): 486.23 → 45.52 MiB stable combined RSS, 412.75 → 38.54 MiB PSS, 30640 → 21280 ms sampled CPU; 86880 evidence rows, 480 journeys and 6240 stops. Maintenance cycles differed (38 TS vs 23 Rust). This is a controlled soak, not a long-term stability guarantee.

## Release blockers
- Wire the worker and maintenance daemons to their production environment config, TLS, reconnect/statement deadlines, signal-driven shutdown, operational health/alert semantics, heartbeat, existing CLI and Docker/Compose contracts. Verify runtime roles and database schema compatibility without changing production.
- Verify canonicalization error isolation, timetable opportunity claiming and evidence updates in longer, concurrent tests. Exercise real database outage and process interruption; use single-owner spool and commit before acknowledgement.
- Finish automatic analytics/retention and scheduler parity in CI. Verify finalized source and aggregate checksums before and after retention, including blocked/unverified inputs.
- Commit a reviewed dependency lockfile, check reproducible ARM64 builds and memory of long-lived services. Benchmark at least realistic normal and peak loads, including outage/recovery.
- Pi synthetic soak passed; run representative captured-feed replay with isolated storage and compare exact outputs and operation-normalized CPU. Exercise rollback before switching the production service. No live dual writes.
- Avoid changing the database schema just to port runtimes. Never extrapolate peak RSS reductions from isolated process runs to the combined worker and maintenance service.

CI uses synthetic deterministic fixtures and disposable local PostgreSQL only. Process CPU includes startup/serialization; streamed variants include digest overhead and retain only per-feed hashes. Actual Raspberry Pi synthetic-workload results are recorded below; production savings have not yet been measured.

## Hardware handoff
See [PI-AUDIT.md](PI-AUDIT.md) for a read-only Pi inventory and release/rollback gates. The packaging workflow exports a checksum-verified audit image so Rust need not be compiled on the Pi.

## Physical Raspberry Pi validation (2026-12-13)

User-supplied report from aarch64 4-core slender-pi, based on commit `50fb7ee77355b1031d1c3d745b2129b6ea086e57`. Report.md SHA-256 as supplied: `6ef12d6ac4c6f69192656cc38df1ccdd9e9ac61edf7667d43b1aa1fde51e3a00`. Raw report not independently retrieved. The operator explicitly authorized local removal of resource limits/watchdogs because the host does not expose memory/swap cgroups; only two experimental launcher scripts were adapted. Disposable DB, loopback and separate spool were retained. No production service replaced.

| Metric | TypeScript | Rust |
|---|---:|---:|
| Worker sampled CPU (ms) | 6730 | 5700 |
| Worker peak RSS (MiB) | 234.84 | 17.95 |
| Worker warm median RSS (MiB) | 176.83 | 16.44 |
| Worker warm median PSS (MiB) | 143.01 | 14.95 |
| Maintenance sampled CPU (ms) | 1770 | 1890 |
| Maintenance peak RSS (MiB) | 119.84 | 9.20 |
| Combined sampled CPU (ms) | 8490 | 7560 |
| Combined peak RSS (MiB) | 324.06 | 27.16 |

60 cycles, 120 trains, 180 persisted feeds, 21720 evidence rows, 120 journeys, 1560 stops; equivalent reported counts, zero errors/invalid/pending spool. Combined peak RSS -91.6%, sampled CPU -11.0%. Maintenance completed 31 TS vs 20 Rust cycles, so the sampled CPU is not operation-normalized; investigate timing and database round trips, do not infer faster maintenance from memory savings. Build rustc/cargo 1.100.1 release took 3m46s. Node 24.24.0/npm 11.21.3 build and test compilation passed. Post-audit host: 4.50 GiB available memory, ~1 MiB swap free, 51.3 C, 98 GiB free disk; temporary containers cleaned up and production healthy per operator. PostgreSQL init file permission corrected locally; preserve that fix in launcher. Rustls deprecated ring provider warning and three moderate npm advisories reported; identify and review before release rather than changing cryptography or dependencies blindly.

## Follow-up validation and dependency audit

The revised concurrent soak keeps synthetic journeys open, eliminating wall-clock closure bias, and compares a deterministic digest of selected semantic journey/stop fields as well as row counts. ARM64 run 49150761881: 60 cycles / 120 trains passed, combined warm median RSS 406.79 → 25.21 MiB, sampled CPU 13000 → 6410 ms, maintenance CPU 6660 → 2700 ms, both 32 maintenance cycles and 2892 vs 2900 updates. Peak 480 trains passed, RSS 441.68 → 45.08 MiB, sampled CPU 29610 → 17010 ms, 40 vs 36 maintenance cycles. 300-cycle extended run passed as well: warm median combined RSS 418.27 → 25.18 MiB, CPU 18540 → 16300 ms, maintenance CPU 8350 → 5450 ms; semantic digest and row counts equal. CPU samples exclude PostgreSQL and are not exact per-operation accounting.

Security audit 49151057321: npm reports three moderate advisories, all via gtfs-realtime-bindings / protobufjs-cli / glob (GHSA-c6wh-w8c3-cv3g). No high or critical npm advisories. Do not apply the proposed forced downgrade to gtfs-realtime-bindings 0.0.6. RustSec RUSTSEC-2026-0459 affects the old bundled SQLite 0.30.1 sys crate; Cargo-resolved upgrade to rusqlite 0.41.1 / libsqlite3-sys 0.39.1 (SQLite 3.54.1) committed at 6327eab. Direct rustls-pemfile dependency removed in favor of existing rustls pki-types PEM API. Locked builds and RustSec rerun required. chrono and chrono-tz have unmaintained advisories (not reported vulnerabilities); plan separate date/time migration with service-day and DST regression tests. Ring provider's post-quantum deprecation warning is not evidence that TLS validation is broken; review provider migration separately.

Container smoke test originally hit an async Docker startup race when reading State.Health before start; fixed by handling the created state and waiting for running/healthy. Full packaged service validation pending. Native spool now records capacity drops in the same SQLite transaction as the corresponding deletion or insertion. Preserve SQLite format and validate queued shedding/cross-runtime reopening.

Updated Cargo lock audit (49152281188) passed with zero known vulnerabilities; chrono/chrono-tz informational warnings remain. TLS (49152281118) and spool compatibility (49152281163) passed on both architectures. Packaged native container restart/doctor/healthcheck (49152135642) passed both architectures before the local progress-healthcheck change. Production profile pure tests and offline config checks passed 49153107885. See RELEASE.md for build, overlay, gates, preflight and rollback. Later healthcheck, active shutdown and image/overlay changes require green CI. No external service credentials were used.

## Real public-feed parity (2026-12-13)

ARM64 run 49157693346 at a3aa2a95acb4d4bfeb37d0c4db01f4040ff87ee3 passed committed ingestion on two independently migrated databases with identical static SHA-256 3b1fdf2ebbcc0dfed6e2bd6471b0122d5774df703362edf3e1264ddd1cb46883. Nine public feeds, 601 Madrid matches, 171 non-Madrid, 1273 unmatched, 0 invalid, 271 inserted and 210 repeated evidence rows, 96 vehicle states, 8 alerts, 10 targets, 9 compressed payloads. All eleven ingestion projections/digests, including exact IEEE-754 vehicle bits, matched. Both canonicalizers created 100 journeys, materialized 1569 stops, closed four journeys, and drained with zero errors; all canonical projections/reports matched. Ingestion-only peak RSS TS 221.03 MiB / Rust 15.50 MiB, sampled CPU 1500/110 ms, wall work 3233/2361 ms. These are short ARM64 CI replay measurements, not combined production CPU or Raspberry Pi measurements. Final release SHA still requires validation. No live database or provider credentials used.
