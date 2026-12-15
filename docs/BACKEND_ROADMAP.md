# Backend optimization roadmap

Rust is the sole production runtime for realtime ingestion and automatic maintenance (PR #44). The next goal is to reduce the permanent CPU/RAM footprint on the Pi, avoid duplicate semantics and retain SQL as the database authority. Next.js stays TypeScript. Each item requires a separate branch, exact functional contracts, measurements and an independently approved deployment.

## Active: Telegram — migration/rust-telegram

Port telegram-ops only. Preserve authorized private-chat commands, callback TTL, durable delivery/checkpoint/incident semantics, digest scheduling in Europe/Madrid, least-privilege reporting role, bounded retry and resource monitoring. No live bot traffic, production changes, schema changes or activation of archive capture during CI. Use existing workflows; measure CPU, peak RSS/PSS and PostgreSQL wire/query budgets against the same fake workload. Start with transport and pure policies, then port durable state, reporting/formatting, resource sampling, scheduler/monitor and service lifecycle. Compare full concurrent daemon behavior and restart/outage recovery before cutover. Retire TypeScript implementation only after native acceptance; no permanent dual runtime.

Integrated benchmark validated on both architectures: see [measured results](NATIVE_WORKER.md#telegram-benchmark). Native Compose/production acceptance passed and Telegram-only TypeScript is removed. Final cleanup CI and live Pi deployment acceptance remain. Manual administrative reporting stays TypeScript until its own migration.

## Deferred — separate future branches

| Order | Branch | Goal and acceptance |
|---|---|---|
| 2 | migration/rust-static-import | Native streaming ZIP/CSV, timetable validation, mapping and transactional activation. Preserve feed checksum, conditional download, rejected-version handling and previous-version semantics. Measure import peak RSS, CPU and DB transfer with identical fixtures. |
| 3 | migration/rust-archive-uploader | Port the uploader separately from PR #40; preserve original bytes, staging/ready/quarantine, idempotent object keys, checksums and quotas. No activation or R2 credentials until archive recovery/restore acceptance and approval. Measure memory/CPU/throughput and failure recovery. |
| 4 | migration/rust-admin-cli | Reuse native canonicalization, closure, aggregate/finalize and doctor; port explicit repair/rebuild, retention authorization/apply and migration administration without duplicating semantics or weakening safety gates. Preserve immutable SQL migrations and role boundaries. |
| 5 | cleanup/backend-node-removal | Only after the preceding migrations: remove retired packages, Node backend container dependencies and duplicate CI/fixtures; retain TypeScript for frontend and test tools where appropriate. Validate ARM64/AMD64 packaging and the complete operational contracts. |

Do not expand the active Telegram branch into any deferred item. Do not equate microbenchmarks with daemon-level resource gains. Production cutover and merge require separate approval.
