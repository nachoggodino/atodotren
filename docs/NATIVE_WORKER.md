# Native worker/maintenance release candidate

**Not a deployment authorization.** Complete all gates and receive explicit operator approval before connecting to live Neon or switching services. No schema changes are required by the native candidate; existing migrations, spool schema, analytics functions, static feed and Telegram services remain shared.

## Build from verified Git

Use an independent clean checkout of the exact green SHA:

    bash scripts/build-native-candidate.sh <approved-full-commit>

No GitHub CLI or artifacts. If explicitly authorized, prefix ATODOTREN_BUILD_USE_SUDO=1 for noninteractive Docker access. The script archives only tracked source, builds with locked dependencies and a versioned Rust builder, and produces atodotren-native:candidate-<sha>. Record builder and runtime image IDs, architecture and revision label. Base tags are not immutable digests. No live mounts, environment files, deployment, or compilation resource limits.

## Offline configuration and preflight

The production-candidate Cargo feature and ATODOTREN_NATIVE_PRODUCTION=true with NODE_ENV=production are required. The audit profile and production profile are mutually exclusive. Production requires the direct Neon TLS endpoint (one .neon.tech host, not -pooler), atodotren_worker login, and DATABASE_SSL_MODE=require (public roots and hostname verification) or verify-full (explicit CA). Do not change the actual connection string automatically. Renfe acquisition requires HTTPS on gtfsrt.renfe.com:443, same-host redirects only. Optional heartbeat must use HTTPS without redirects. SMTP requires certificate-verified TLS, paired authentication and valid sender/recipients; no plaintext test flag. Telegram remains a separate TS service.

Use the actual live Compose project and exact original file set, including the Neon override. Apply compose.native-candidate.yaml last, setting ATODOTREN_NATIVE_IMAGE to the verified image. Inspect only non-secret fields and image/volume IDs; never print raw Compose configuration or environment. The overlay changes only worker and maintenance; it inherits URLs and spool volume. One-off config-check ingest / config-check maintain commands do not connect or open spool, though Compose run inherits mounts. Run one-off containers only with approval and --no-deps. Doctor is read-only, but any actual live DB connection requires approval. Do not use doctor periodically.

## Gates before cutover

- Required CI on exact SHA green: RustSec, TLS, spool compatibility, real-commit canonicalization, extended soak with semantic digest, packaged restart/local healthcheck, active SQL/HTTP shutdown, production profile/image and Compose overlay.
- Representative real-feed corpus replay with corresponding static data, isolated databases; synthetic fixtures alone are insufficient.
- Confirm actual Neon direct endpoint/TLS/roles and SMTP/heartbeat contract without exposing credentials. No real notification tests without approval.
- Verify no incompatible migration, healthy DB and active static feed, free disk. Cold startup without DB/static cache cannot normalize unknown live entities. Record original image IDs and pin unique rollback tags, exact Compose files, volume, poll freshness, spool stats, container health, baseline resources. Never copy a live SQLite database without consistent backup procedure.

## Cutover (only after explicit operator GO)

Define shell command arrays from the actual deployment, not guessed paths. The original Compose invocation retains all original files; the native invocation adds the overlay last. Stop old worker and maintenance gracefully and confirm both are stopped. Then run the native Compose invocation with up -d --no-deps --force-recreate worker maintenance. No automatic pull/build, no migrations, no changes to PostgreSQL, static import, Telegram or frontend. Preserve the spool volume, UID/GID 1000, and single-writer rule. Stop grace period is three minutes; SIGTERM is observed at safe transaction/feed boundaries. A blocked SQL/HTTP operation may still wait for timeout. Investigate any abnormal stop before replacement.

## Verify and rollback

The isolated packaging regression now exercises the unchanged TypeScript runtime image, native audit image, and TypeScript rollback image in sequence against one disposable PostgreSQL instance and named spool volume. It requires fresh polls and fully drained versioned maintenance after each handoff, and retains the native restart/SIGTERM/healthcheck assertions. The persistence suite additionally reopens native-written pending records with the actual TypeScript replay CLI, both after a simulated commit/ack interruption and before the first DB commit. Both gates passed on AMD64 and ARM64 at 32c7b81 (runs 49160732124 and 49160732213); they do not authorize a live cutover.

Local healthchecks monitor successful durable ingest or completed core maintenance cycles, with zero extra DB requests. They are not a complete DB freshness check; monitor polls, matching, spool backlog/drops, canonical updates, finalization and daily/Telegram operations separately. Compare RSS/PSS/CPU with original live baseline once warm. On persistent errors or abnormal gaps, stop both native writers gracefully, verify stopped, and recreate only worker and maintenance with the original Compose file set (without the native overlay) plus image-only override selecting the pinned previous TS images. Preserve DB, schema, volume and evidence versions; never dual-write. Verify freshness and spool recovery. Keep old images until at least one full operational day and maintenance/finalization window has passed.

## Release CI scope and integration notes

`Native runtime regression` is the automatic AMD64/ARM64 regression gate: one Rust release build and npm setup per architecture, then every functional suite previously covered by the fourteen independent workflows. All suites run even if an earlier test fails, provided setup succeeded. The original workflows remain available as manual diagnostics once registered on the default branch. Packaging, real Renfe replay, production profile, security audit and resource soak remain independent gates. A new regression run supersedes older runs for the same ref; never interpret a cancelled run as a pass.

The production-candidate feature excludes the standalone laboratory CLI and prototype pipeline, reducer and durability modules at compile time. Audit builds retain all differential and benchmark commands; both builds share the actual runtime implementation. Production commands and the offline profile guard are verified by the production configuration workflow. The archive producer is included in both runtime profiles. An empty or unset ARCHIVE_SPOOL_PATH creates no archive process; an absolute path enables the local producer. Config-check validates the options without touching disk. The internal child accepts only a local framed stdin protocol and is launched with a cleared environment.

The original standalone matcher, prototype lab and prebuilt Pi audit bundle are research/diagnostic workflows, not automatic checks for every runtime edit. Their push triggers are limited to their own inputs; the tests and manual workflow-dispatch declarations remain. The committed-schema differential, decoder, matching, native worker, canonicalization, retention, spool, TLS, SMTP, shutdown, packaging and concurrent soak checks remain automatic where configured. Do not waive these functional gates to reduce queue pressure. Do not use prototype benchmark status as release evidence.

Real replay now has a committed corpus mode: independently migrated local databases, identical imported static ZIP, per-poll commits for both runtimes, full ingestion projections, and a bounded canonicalization drain with matching reports and complete durable journey/stop projections. Synthetic worker core retains its rollback-only fixture mode. The real-corpus gate passed again on ARM64 at 32c7b81 (run 49160732147). New runtime revisions require revalidation. Closure/analytics over real data are not covered by this new gate.

Keep the direct Neon endpoint for the first native cutover: the client sets a session-level statement_timeout after connection, and maintenance reuses prepared statements. Transaction-pooler compatibility has not been verified for these contracts. Do not rewrite the operator's connection string; confirm the actual host type without printing it. TLS must keep certificate and hostname verification.

The separate long-term archive PR #40 remains unmerged. Native capture observes each actual HTTP attempt before decoding, using the same metadata, shared SQLite quota, durable staging/ready/quarantine protocol and producer/rejection status files. No extra Renfe requests and no R2 credentials in the native worker or its child. A single dedicated supervisor dispatches to a local Rust subprocess; the queue is bounded at 8 records including in-flight and 64 MiB payloads; disk/SQLite I/O occurs outside ingestion. The child has a 60s IPC deadline and is restarted after a 30s outage; shutdown drains for up to 5s then aborts and kills the child. Failed or ambiguous captures are not retried blindly. Archive rejection and stale producer status expose coverage gaps; the existing ready records are preserved. Missing disk or quota failure must not invalidate operational ingestion. The monitor may be unable to write a marker while disk is unavailable; a missing/stale status remains an independent signal. Keep static import, R2 uploader and Telegram archive monitor in TypeScript.

The native spool writer and PR #40 uploader passed interoperability on both architectures at f95034b (run 49162353401). The integrated candidate additionally tests retry failures, malformed bytes, response limits, a deliberately suspended archive child, queue overflow, quota rejection, credential isolation and exact original hashes. The ARM64 baseline soak includes an extra run with the archive process tree in the measured resources. It does not measure R2 uploads, network costs, or uploader CPU/RAM. Enable the archive overlay only after separately integrating PR #40, passing all gates, verifying the actual SSD and permissions, and approving a private restore and live pilot. The native worker can be deployed with the archive path unset before that separate approval.

## Limitations

No production deployment occurred. Exact-candidate real replay, provider-level checks and cutover validation remain gates. Manual repair/admin/migrations/static import stay TS. Reconcile any main changes before merge; keep the archival branch and remote storage approval separate. Chrono/chrono-tz unmaintained advisories are tracked; replace only with DST/service-date regression coverage. No forced npm downgrade.

## Finalization diagnostics

Maintenance's `maintenance.cycle` log includes bounded `diagnostics` on the `finalize` operation: stage, date/month scope, duration, SQLSTATE on database errors, and structured report status/blockers/counts. Raw PostgreSQL error messages and connection details are not emitted. `57014` means a cancellation (possibly statement timeout), not proof of a timeout by itself. A failed stage is not marked successful, no retention authorization or manual acknowledgement is automatic, and core maintenance health remains independent. Inspect these events before changing statement timeouts or historical data.
