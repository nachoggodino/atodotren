# Native worker research and regression harness

The maintained Rust runtime has moved to [`crates/worker-native`](../../crates/worker-native). See the [release runbook](../../docs/NATIVE_WORKER.md) for deployment gates. This directory contains isolated tests, historical measurements and prototype diagnostics only.

---

# Rust worker experiment — phase 1

Isolated research, not a deployment. No application, SQL, Docker, credentials,
network or production paths are changed. This measures a narrow but real
CPU-bound stage: matching against a synthetic in-memory static index, using
the current production matchTrip function as the oracle.

Explicit service dates only; temporal inference, real GTFS decode, persistence,
calendar projection and spool are not ported. Each fixture includes active
and previous versions, exact and route/time fallback, ambiguous identities,
invalid stop hints, service-date mismatches, incomplete lookup and national
trips. The runner compares every result and checksum, then reports five
independent-process medians on the same host, rotating implementation order.

Four variants separate algorithm improvements from the language effect:
production TypeScript scan, indexed TypeScript calling production matchTrip,
native Rust scan, indexed native Rust. RSS and CPU are whole process metrics,
not heap-only. Setup and matching times are measured separately. Multipliers
1/2/5/10 correspond to 120/240/600/1200 synthetic trips, not a claim about
actual nationwide feed coverage. No regression threshold: this is exploratory.
Native ARM64 CI is an approximation, not a Raspberry Pi measurement.

Run after npm ci and npm run build:
```sh
rustc --edition=2021 -D warnings -C opt-level=3 experiments/rust-worker/matcher.rs -o /tmp/atodotren-rust-matcher
node experiments/rust-worker/compare.mjs
```

Reports and input fixtures in rust-worker-report/ (GitHub Actions artifacts).
The next phase would port the decoder/normalizer and actual long-lived worker
only if measurements justify the additional complexity.
