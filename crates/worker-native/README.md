# Native worker and maintenance

The Rust runtime shares the production PostgreSQL schema, SQLite outage spool and semantic contracts with the TypeScript implementation in `apps/worker`. The latter remains available for rollback, Telegram, static imports, migrations and administration.

- `src/`: acquisition, decoder, matching, persistence, canonicalization, maintenance, operations and SQL.
- `src/audit/`: laboratory-only entry point and historical prototypes; excluded from the production-candidate build.
- `experiments/rust-worker/` at repository root: differential integration tests and benchmark records.

Build a local audit executable: `cargo build --locked --release --manifest-path crates/worker-native/Cargo.toml`.
Build a production candidate from a pinned clean Git checkout: `bash scripts/build-native-candidate.sh <approved-sha>`.

See [the native release runbook](../../docs/NATIVE_WORKER.md). Production is not authorized by a build.
