# Raspberry Pi: isolated audit and migration decision

This procedure does not deploy Rust. Do not edit the live checkout, production Compose, existing containers, volumes, environment, database, or spool. Both native services still reject non-audit database and feed targets.

## Gate 1: read-only host inventory

From an independent checkout of this branch, run `bash experiments/rust-worker/pi-preflight.sh`. Alternatively execute that script directly from a verified copy, without checking out or updating the production tree. Return the output, including architecture, available memory, swap, Docker resources, disk and pressure. Never return credentials, container environment, .env files, connection strings or logs with secrets.

A concurrent comparison would start a temporary PostgreSQL instance and TS/Rust fixtures, so it is **not** safe to assume spare memory exists. Do not start it on a host under memory pressure. Determine a hardware-audit budget and choose an idle test host or an approved window first. Production service RSS from Docker is not directly comparable to PSS or cgroup memory.

## Gate 2: prebuilt candidate

The experimental native packaging CI exports the architecture-specific runtime image as `native-runtime.tar.gz` and `native-runtime.sha256`. Select the successful ARM64 artifact from the exact candidate commit. Verify `sha256sum -c native-runtime.sha256`. The image is for audit only; do not use the production image tag or Compose project. Loading the image is optional and requires enough disk; no need to build Rust on the Pi.

The native binary and the Docker image do not yet support production targets. The current soak harness additionally needs Node 24, built TS packages, Docker and a fresh disposable PostgreSQL on loopback. Run this on a separate host or approved hardware audit window, using a distinct checkout. Never source the live .env. The shell harness generates local test URLs and removes only its own temporary database container. Do not run it if doing so could cause OOM or degraded production ingesta.

## Gate 3: release and rollback (not approved yet)

Before switching any live service: finish peak-load parity; compare representative production feed replay (sanitized, immutable captured fixtures); verify Neon TLS/roles and SMTP TLS/authentication without exposing secrets; prove shutdown during active SQL and HTTP, and validate both services with the production healthcheck contract. Verify exact SQL output and resource budgets, not only row counts.

Deploy only after explicit approval and a pinned tested image. Keep the existing Node image and Compose definitions available. Never run two worker processes against the same SQLite spool, or two ingesters against the same production database. Stop the old worker gracefully, record pending count, then start the new worker with the same volume and permissions only when cross-runtime replay has been validated. Maintenance must remain single-owner. Monitor poll freshness, matching, spool, version/checksum parity, memory/CPU, restart count and health. On any failure, stop native processes gracefully before restoring the pinned TS image; preserve spool and DB; no database reset, migrations, deletes or volume recreation. Telegram, static import and administration remain TS. A production switch is intentionally not possible with the current experimental binary.
