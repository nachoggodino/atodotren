# Production Rust runtime

Ingestion and automatic maintenance run in Rust in production on ARM64 since 2026-12-14. The initial revision was `1532147f80e2196e0b2d276d5d86ff80d0945c90`; maintenance was independently updated to `6987a292322d547ebc64d37d65d126297d8214da` for historical finalization. Telegram uses the native runtime in Compose and its obsolete TypeScript implementation has been removed. The current live instance remains TypeScript until separate deployment approval. TypeScript is retained for static import, migrations, manual repair and administration, and historical-schema fixtures. The remaining Node administrative doctor inspects SQLite without creating, expiring or modifying the queue. GTFS realtime decoding, matching, normalization and persistence are exclusively native. PostgreSQL remains the authority for analytics and verification. No change of schema or retention policy is implied by runtime releases.

## Build and validate

Use an independent clean checkout of the exact green SHA:

    bash scripts/build-native-candidate.sh <approved-full-commit>

The script archives tracked sources, compiles locked dependencies using a versioned Rust builder, and produces `atodotren-native:candidate-<sha>`. The existing tag/feature/overlay names are deployment interfaces, not an experimental status. Record architecture, revision label and image IDs. Base tags are not immutable digests. The build does not start live services. Monitor Pi resources during compilation. Use `ATODOTREN_BUILD_USE_SUDO=1` only if explicitly authorized.

Require green native regression (AMD64/ARM64), packaging, production profile, real public-feed replay, concurrent soak and relevant repository, security and database audits for the exact revision. Independent functional contracts use isolated databases. Real replay covers committed ingestion and canonicalization, not complete historical closure/analytics. No skipped or cancelled gate counts as success.

## Production configuration and deployment

The production-candidate Cargo feature, `ATODOTREN_NATIVE_PRODUCTION=true` and `NODE_ENV=production` are mandatory; the local audit profile is mutually exclusive. Production requires the direct Neon TLS endpoint (not -pooler), atodotren_worker login, and DATABASE_SSL_MODE=require (certificate/hostname validation) or verify-full (explicit CA). Never rewrite the live connection string automatically. Renfe acquisition requires HTTPS on gtfsrt.renfe.com:443, same-host redirects only. Heartbeat requires HTTPS without redirects. SMTP requires certificate-verified TLS, paired authentication and valid sender/recipients. Telegram uses the separate `atodotren_telegram` login and `api.telegram.org:443` with HTTPS, no redirects and a bounded response size. Never print secrets or raw Compose config.

Use the actual deployed project and file set including the local Neon override; `compose.yaml` defaults worker and maintenance to Rust. The existing `compose.native-candidate.yaml` is an explicit verified-image pin for installed configurations and is applied after the Neon override, before any service-specific image override. The base local PostgreSQL configuration is not a valid native production target. Pin the verified image. When updating only one service, use a persistent service-specific image override rather than changing the shared image variable. Offline `config-check ingest` and `config-check maintain` do not touch the database or spool.

Before deploying, confirm free disk, active static feed, healthy DB, exact service IDs, image IDs, configuration, volume, poll freshness, spool and baseline resources. Preserve the existing volume and ownership. Never copy a live SQLite database without consistent backup. Require explicit operator GO. Stop only the service being replaced gracefully, confirm it is stopped and recreate only that service with --no-deps --no-build --pull never. Never start overlapping instances of the same writer. Stop grace is three minutes; SIGTERM is checked at safe boundaries. Do not execute migrations or static imports as an incidental part of runtime deployment. Verify several healthy cycles, durable polls, spool and resource use. Healthchecks use local progress and do not prove DB freshness. Keep known-good image IDs for operational recovery; Git history preserves previous implementation revisions.

For recovery of a historical day outside the ordinary window, stop continuous maintenance, use the same production image/config for `maintain --once` with a temporary window covering current Madrid time, inspect structured events and verify that the intended date reached verified. Restore ordinary continuous maintenance only after the one-shot terminates. Do not override quality checks, dates or retention. The automatic scheduler retries during its configured window and selects at most seven unverified historical days.

## Telegram-only deployment (PR #45)

Require green CI at the exact approved revision. Build the image without starting anything. Keep the existing worker and maintenance image pins untouched. Confirm the current Telegram configuration uses the direct Neon endpoint and reporting login, with verified TLS; do not print the URL, token or chat identifiers. Offline validation must use `config-check telegram` on the new image with the actual Telegram configuration and without network. Preserve the existing read-only spool and optional host metrics mounts. No migration, role change, static import or retention operation is needed.

After explicit operator approval, pin the new revision only for `telegram-ops` in the final service-specific Compose override. Gracefully stop the previous bot and verify it stopped; never run two pollers. Recreate only `telegram-ops` using the existing Compose project and file set with `--no-deps --no-build --pull never`. Verify its image and architecture, healthy progress, private /status, /daily and /resources responses, checkpoint continuity and delivery markers without printing message content or secrets to logs. Use the existing explicit manual test only if requested: `docker compose <existing project/file options> run --rm --no-deps telegram-ops telegram-ops test-notification --confirm-send`. Observe several cycles, resource use and the next scheduled digest. Measure the live Pi separately; the CI numbers below are not production measurements.

The native polling loop pauses getUpdates if its PostgreSQL session/lock is lost, and reacquires the lock and durable offset before resuming. The watchdog can issue a process-local database outage/recovery notice. Reconciliation of a successful command send with a lost database session is tested; exactly-once delivery across process death or an ambiguous HTTP result is not claimed.

## Telegram benchmark

Validated on commit `b8e293fef6d72af6396c1983136707b35e9a89d0`, native regression run [49403619226](https://github.com/nachoggodino/atodotren/actions/runs/49403619226). Three fresh processes per runtime, 24 identical local long polls, 11 delivered commands, one maintenance cycle and 12 finalized journeys with actual PostgreSQL reporting/state. Medians; CPU is process CPU, not total server CPU. Peak RSS (GNU time) and warm RSS/PSS (/proc) are independently sampled. Wire bytes exclude network/TLS overhead.

| Architecture | Runtime | CPU ms | Peak RSS MiB | Warm RSS MiB | Warm PSS MiB | Wall ms | DB wire bytes | Connections |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| ARM64 | TypeScript | 510 | 121.43 | 106.26 | 77.33 | 3380 | 62131 | 3 |
| ARM64 | Rust | 30 | 8.60 | 8.70 | 7.33 | 3080 | 43222 | 2 |
| AMD64 | TypeScript | 420 | 116.30 | 107.57 | 76.38 | 3300 | 62122 | 3 |
| AMD64 | Rust | 10 | 10.12 | 10.13 | 8.14 | 3060 | 43211 | 2 |

## Archive and remaining services

PR #40 is separate. Native archive capture remains disabled when ARCHIVE_SPOOL_PATH is unset. Its local child has bounded IPC and queue, cleared environment, durable staging/ready/quarantine and shared spool quota; it never receives R2 credentials. Do not activate capture/upload without independent archive integration, SSD validation, restore testing and approval. The uploader and Telegram archive monitor remain TypeScript.

Manual repair, rebuild, administrative retention authorization/apply, static import and SQL migrations remain TypeScript. Both TypeScript daemons and the manual TypeScript spool replay command have been removed. The native worker replays its durable spool automatically. Manual aggregate, finalize, canonical repair and retention commands remain TypeScript. Do not remove these paths as obsolete runtime code. Review chrono/chrono-tz informational advisories separately with DST/service-date coverage. Do not force npm dependency downgrades.

## Finalization diagnostics

Maintenance's `maintenance.cycle` log includes bounded `diagnostics` on the `finalize` operation: stage, date/month scope, duration, SQLSTATE on database errors, and structured report status/blockers/counts. Raw PostgreSQL error messages and connection details are not emitted. `57014` means a cancellation (possibly statement timeout), not proof of a timeout by itself. A failed stage is not marked successful, no retention authorization or manual acknowledgement is automatic, and core maintenance health remains independent. Inspect these events before changing statement timeouts or historical data.

Historical timetable materialization alone uses a transaction-local 120,000 ms statement timeout. It restores the configured session timeout on commit or rollback; ingestion, canonicalization, closure, aggregation, other finalization stages and retention retain their normal limits. This is intentionally bounded below the three-minute container stop grace, with shutdown checks between finalization stages. Production observations on 2026-12-14: 22 of 24 failed finalizations lasted approximately 30.6s at a configured 30s limit, whereas previous successful materializations plus following work took roughly 70s. The original SQLSTATE was not retained, so production verification is still required. CI reduces only the disposable audit session timeout to 5s, injects a cancellation and a 5.5s successful materialization, checks the effective 120s setting, and checks session restoration on failure and success.
