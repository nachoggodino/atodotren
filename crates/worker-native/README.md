# Native worker and maintenance

Rust is the production runtime for realtime acquisition and automatic maintenance. PostgreSQL owns shared analytics and verification contracts; the SQLite outage spool is durable and compatible with the administrative tools.

- `src/`: production acquisition, decoding, matching, persistence, canonicalization, maintenance, operations and SQL.
- `src/audit/`: isolated test entry point, excluded from production builds.
- `experiments/rust-worker/`: native integration and benchmark harnesses, not a second production runtime.

Build the isolated test executable: `cargo build --locked --release --manifest-path crates/worker-native/Cargo.toml`.
Build a production image from an exact, clean Git checkout: `bash scripts/build-native-candidate.sh <approved-sha>`.

See the [production runbook](../../docs/NATIVE_WORKER.md). The explicit profile guard and pinned revision are required. TypeScript remains for static import, Telegram and administrative operations; existing reference tests are not deployment instructions.
