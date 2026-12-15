# Backend optimization roadmap

Rust is the sole production runtime for realtime ingestion and automatic maintenance (PR #44). The next goal is to reduce the permanent CPU/RAM footprint on the Pi, avoid duplicate semantics and retain SQL as the database authority. Next.js stays TypeScript. Each item requires a separate branch, exact functional contracts, measurements and an independently approved deployment.

## Completed: Telegram — PR #45

Squash merge `5defaedbd6f76cd58c1aab7cc56dd41efa359430`, 11/11 workflows successful after merge. Operator reports deployment of Telegram alone on ARM64, existing worker/maintenance container IDs unchanged. All services healthy, one advisory-lock owner, checkpoint continuous, 61/61 deliveries marked delivered, no duplicates or pending deliveries. Live RSS Telegram 111.6 → 10.6 MiB; PSS 111.6 → 9.5 MiB. Total RSS across three services 213.8 → 114.3 MiB. Two PostgreSQL connections intentionally replace one observed live connection; CPU observations are not a controlled comparison. Manual command/digest acceptance remains pending.

## Active: static import — migration/rust-static-import

See [static import migration study](RUST_STATIC_IMPORT.md). Keep this branch limited to static acquisition, parsing, normalization, transactional loading, acceptance and mechanical Rust warning fixes that cannot alter runtime behavior. Do not change existing live worker, maintenance, Telegram, archive or administrative CLI semantics. No production changes or schema migrations.

## Deferred — separate future branches

| Order | Branch | Goal and acceptance |
|---|---|---|
| 3 | migration/rust-archive-uploader | Port the uploader separately from PR #40; preserve original bytes, staging/ready/quarantine, idempotent object keys, checksums and quotas. No activation or R2 credentials until archive recovery/restore acceptance and approval. Measure memory/CPU/throughput and failure recovery. |
| 4 | migration/rust-admin-cli | Reuse native canonicalization, closure, aggregate/finalize and doctor; port explicit repair/rebuild, retention authorization/apply and migration administration without duplicating semantics or weakening safety gates. Preserve immutable SQL migrations and role boundaries. |
| 5 | cleanup/backend-node-removal | Only after the preceding migrations: remove retired packages, Node backend container dependencies and duplicate CI/fixtures; retain TypeScript for frontend and test tools where appropriate. Validate ARM64/AMD64 packaging and the complete operational contracts. |

Do not expand the active static import branch into any deferred item. Do not equate microbenchmarks with daemon-level resource gains. Production cutover and merge require separate approval.
