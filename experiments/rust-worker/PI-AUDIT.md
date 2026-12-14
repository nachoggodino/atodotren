# Raspberry Pi: isolated audit and migration decision

This procedure does not deploy Rust. Do not edit the live checkout, production Compose, existing containers, volumes, environment, database, or spool. Default native builds still reject non-audit targets. The production profile and actual deployment procedure are separate: see [the production runbook](../../docs/NATIVE_WORKER.md).

## Gate 1: read-only host inventory

From an independent checkout of this branch, run `bash experiments/rust-worker/pi-preflight.sh`. Alternatively execute that script directly from a verified copy, without checking out or updating the production tree. Return the output, including architecture, available memory, swap, Docker resources, disk and pressure. Never return credentials, container environment, .env files, connection strings or logs with secrets.

A concurrent comparison would start a temporary PostgreSQL instance and TS/Rust fixtures, so it is **not** safe to assume spare memory exists. Do not start it on a host under memory pressure. Determine a hardware-audit budget and choose an idle test host or an approved window first. Production service RSS from Docker is not directly comparable to PSS or cgroup memory.

## Gate 2: optional prebuilt audit image

The native packaging CI exports the architecture-specific runtime image as `native-runtime.tar.gz` and `native-runtime.sha256`. Select the successful ARM64 artifact from the exact candidate commit. Verify `sha256sum -c native-runtime.sha256`. The image is for audit only; do not use the production image tag or Compose project. Loading the image is optional and requires enough disk; no need to build Rust on the Pi.

The default audit binary and image do not support production targets. The current soak harness additionally needs Node 24, built TS packages, Docker and a fresh disposable PostgreSQL on loopback. Run this on a separate host or approved hardware audit window, using a distinct checkout. Never source the live .env. The shell harness generates local test URLs and removes only its own temporary database container. Do not run it if doing so could cause OOM or degraded production ingesta.

## Gate 2b: historical local benchmark launcher (not the release build)

Use an independent clean Git checkout of the exact experimental commit. Run `bash experiments/rust-worker/pi-audit-local.sh <full-commit-sha>` as the normal user. If authorized for Docker access only, prefix with `PI_AUDIT_USE_SUDO=1`; do not change group membership or socket permissions.

The historical benchmark launcher archives the pinned Git commit into a fresh private directory under HOME, uses the local Docker socket, and compiles Rust and TypeScript **sequentially**, each limited to one CPU, 2 GiB RAM, zero additional swap, and one Cargo job. It requires 4 GiB available memory before compilation and checks active swapping, 12 GiB of disk in HOME and Docker storage, temperature and memory during the build. Dependency downloads use public registries; no Actions artifacts, GitHub token, live environment, or production mounts. Image assembly reuses the tested audit Dockerfile; Docker daemon overhead and image transfer are outside the builder CPU/RAM limits. Image tag includes the exact Git commit, image ID is checked, and public builder image IDs and versions are recorded. Cargo and npm use lockfiles; builder tags may change.

The existing isolated comparison starts only after the local image smoke check. Default is 60 cycles; `PI_AUDIT_CYCLES=20` permits a smaller smoke run. Stop on any safety limit or build failure, do not increase resource caps automatically. The launcher retains build logs, host monitor and test results in its own directory, and removes only its disposable containers.

## Physical audit result

The operator completed the 60-cycle synthetic comparison on slender-pi using locally adapted launchers (explicitly authorized without cgroup caps). The supplied numbers and provenance are available in [the historical migration record](https://github.com/nachoggodino/atodotren/blob/6987a292322d547ebc64d37d65d126297d8214da/experiments/rust-worker/MIGRATION.md). The source benchmark launcher retains its historical cgroup-dependent defaults and is not suitable for this Pi without the previously authorized local adaptation. A repeat is not required merely to confirm the RAM benefit. For the actual release candidate, use the separate build-native-candidate.sh procedure in the [production runbook](../../docs/NATIVE_WORKER.md): it builds from pinned Git locally without cgroup caps, watchdogs, GitHub CLI or artifacts. Do not change host settings to satisfy the old benchmark harness.

## Production deployment is separate

This audit is disposable and does not authorize changes to the running services. Follow [the production runbook](../../docs/NATIVE_WORKER.md) for native image deployment and service-specific recovery. Never run two writers against the same production database or SQLite spool.
