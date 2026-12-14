# Testing architecture

This document is the authoritative testing policy for Atodotren. It exists to keep the suite useful as the project grows and to prevent incremental feature work from producing duplicated, brittle or implementation-driven tests.

The goal is **high regression value with the smallest reliable test surface**. Test count and line coverage are not goals by themselves.

## Principles

1. **Test observable contracts, not implementation trivia.** A test should fail because behavior, data semantics, safety or an explicit compatibility contract changed unexpectedly.
2. **One invariant, one owner.** Boundaries such as delay bands, freshness rules, lifecycle-state precedence and configuration safety are tested exhaustively once at their owning layer. Higher layers only prove that they consume the contract correctly.
3. **Use the cheapest capable layer.** Pure functions belong in unit tests. SQL semantics and privileges belong in PostgreSQL integration. Browser behavior belongs in Playwright.
4. **A test should have one main reason to fail.** Avoid acceptance tests that simultaneously lock copy, CSS, layout, routing, persistence and data semantics.
5. **Names describe the subsystem, not the history.** `trip-matching.test.ts` is good. `milestone5-corrections.test.ts`, `regression-123.test.ts` and `misc.test.ts` are not.
6. **Fixtures are infrastructure, not product behavior.** Keep only enough fixture-contract coverage to trust the scenarios consumed by other tests.
7. **Performance gates must be deterministic.** Prefer structural bounds (bounded DOM, bounded query result, index use) over wall-clock thresholds on shared CI hardware.

## Test layers and ownership

### Core and worker unit tests — `tests/unit/`

Use for deterministic TypeScript logic and isolated failure modes: parsing, normalization, matching, canonical evidence rules, retry/state machines, logging/redaction, shutdown, configuration and migration inventory logic.

Good examples:

- DST and `>24:00` Madrid service-time conversion;
- exact/fallback trip matching and ambiguity;
- evidence precedence and stale/duplicate handling;
- secret redaction and serialization failure;
- retry/backoff or incident-state transitions;
- strict CLI option parsing when the test does not need a real database.

Do not use unit tests to read repository files and assert that particular strings still exist in `package.json`, Compose or migrations. Those are repository contracts or integration behavior.

Prefer one file per cohesive subsystem. A soft ceiling of roughly 500 lines is a signal to split a suite; the repository guardrail rejects unit-test files above 600 lines. Shared helpers should be extracted only when they remove meaningful duplication across closely related suites.

### PostgreSQL integration — `tests/integration/`

Use a real PostgreSQL instance for contracts that PostgreSQL itself owns:

- migrations and rollback/serialization behavior;
- roles, grants and least privilege;
- SQL functions/views and authoritative data semantics;
- canonicalization/aggregation/finalization/retention interactions;
- constraints, triggers and transactional integrity;
- representative query plans where an index/plan shape is part of the production contract.

Keep capabilities independently diagnosable. Do not create one giant chronological acceptance scenario merely because features were delivered together. A setup step may be shared, but unrelated assertions should not depend on prior tests mutating the same database into an undocumented state.

Integration filenames describe capabilities such as `aggregation-retention.test.ts`, `reporting-telegram.test.ts` or `postgres.test.ts`; never milestones.

Two legacy integration scenarios are intentionally retained as shared-database acceptance harnesses: `postgres.test.ts` and `aggregation-retention.test.ts`. Splitting them correctly requires redesigning their database fixture lifecycle, not mechanically cutting the files. Their current size is therefore **frozen by CI**: do not add new responsibilities to either file. New integration capabilities must go into focused files, and any future refactor of these two harnesses should first introduce isolated reusable database setup so the resulting tests are independently runnable.

New integration files have an 800-line hard ceiling. This is a guardrail, not a target; most should be far smaller.

### Web unit tests — `apps/web/tests/unit/`

Use for web-domain policies, adapters, row parsing, request/filter policy, cache behavior, semantic presentation mapping and fixture contracts.

Important ownership examples:

- `delay-policy.test.ts` owns numeric delay-band boundaries;
- `live-status.test.ts` owns semantic status thresholds;
- `matrix-presentation.test.ts` owns lifecycle-state precedence and verifies representative consumption of delay policy, but does not duplicate every delay boundary;
- `data-policy.test.ts` owns the distinction between feed health and vehicle freshness;
- adapter-contract tests own the frontend-facing semantic contract shared by fixture and PostgreSQL adapters.

Do not promote a pure mapping to Playwright just because it eventually affects UI text or color.

### Browser acceptance — `apps/web/tests/e2e/`

Playwright is reserved for behavior that needs an actual browser or a full rendered application:

- routing and navigation;
- keyboard/focus behavior;
- accessible interaction contracts;
- service worker, cache and offline behavior;
- browser persistence such as theme/refresh preferences;
- virtualized matrix scrolling/interactivity;
- a small representative accessibility smoke set;
- a genuinely engine-specific WebKit acceptance path.

Playwright must **not** lock implementation styling. Forbidden patterns include:

- exact Tailwind utility classes;
- `toHaveCSS(...)` for palette, pixel sizes, borders or typography;
- geometry checks via `boundingBox()` for ordinary layout;
- exact pixel alignment or computed-style assertions;
- repeating pure domain thresholds/symbol mappings already covered by unit tests.

A visual change should not make functional CI red unless it breaks an explicit accessibility or interaction contract. Screenshots may be retained as diagnostic artifacts, but should not become manual snapshot assertions by default.

Chromium desktop and mobile are not two independent engines. Run both only where viewport behavior matters. If a behavior is engine-level rather than viewport-level, one Chromium project is enough. `@webkit` is reserved for browser-engine risk; do not use it as a second copy of an ordinary Chromium scenario.

## What to test when adding a feature

Before writing a new test, answer these questions in order:

1. What concrete regression would this test catch?
2. Which existing test owns the underlying invariant?
3. Can the new behavior be added to that owner instead of creating another suite?
4. What is the cheapest layer that can prove the behavior?
5. Is this assertion about behavior, or merely about how the current implementation happens to render it?
6. Would deleting this assertion materially reduce confidence? If not, do not add it.

Typical decisions:

- New numeric boundary in domain policy → unit test at the policy owner.
- Same boundary shown in a card → no extra E2E threshold test; one acceptance path proving the card renders is enough.
- New SQL freshness rule → real PostgreSQL contract, plus adapter semantic contract if mapping changes.
- New keyboard interaction → browser acceptance.
- New Tailwind spacing or icon size → no functional test; inspect visually.
- New repository naming/immutability rule → repository contract script.

## Merge, delete or keep?

Delete a test/assertion when it only:

- mirrors implementation structure without protecting behavior;
- checks a static string already exercised by real build/integration behavior;
- duplicates an invariant owned at a lower layer;
- locks CSS/pixels that product iteration is expected to change;
- tests a fixture more thoroughly than the production contract it supports.

Merge tests when they represent one user flow or one state-machine contract and share setup without obscuring failure meaning.

Keep tests separate when failures should route to different owners or subsystems, even if setup looks similar.

## Fixtures

Fixture scenarios exist to make browser and adapter acceptance deterministic. Their unit suite should only prove that the named scenarios expose the essential states relied upon elsewhere (for example healthy/stale/outage, history filters materially changing data, or an explicitly unavailable capability).

Do not re-test every train position, matrix symbol and aggregate value inside `fixtures.test.ts` if schematic, presentation or adapter-contract suites already own those semantics.

## Browser matrix policy

The default Playwright projects are:

- desktop Chromium for the main acceptance surface;
- mobile Chromium for viewport-sensitive behavior;
- WebKit for a deliberately small browser-engine acceptance subset.

Tests that only need one Chromium project should skip the other viewport explicitly and state why. A test should carry `@webkit` only when the underlying behavior is plausibly browser-engine sensitive (for example offline bootstrap or virtualization/interaction behavior).

## PostgreSQL version matrix

PostgreSQL 18 is the production target and receives the full worker/database acceptance contract. PostgreSQL 16 is a compatibility target and should prove migration, privilege and representative public/runtime query compatibility without rerunning every expensive production acceptance scenario.

Do not mutate the checked-out migration directory to run a historical migration inventory. Historical worker acceptance must use an isolated worktree or other isolated inventory.

## Repository contracts

`scripts/check-test-architecture.sh` is intentionally simple and runs before expensive CI work. It rejects:

- test filenames based on milestones/corrections/miscellaneous chronology;
- CSS/class/geometry implementation assertions in Playwright;
- unit tests that grep tracked migration/Compose/package source as a substitute for behavior;
- unit-test files that grow past the architecture budget;
- new oversized integration files, and growth of the two frozen legacy integration harnesses;
- broad browser specs that should be split by user/browser behavior.

When a source-shape invariant is genuinely necessary, add it to an explicit repository contract check rather than disguising it as a unit test.

## Agent checklist

Before finishing any change that touches tests:

- [ ] Read this document.
- [ ] Search for an existing owner of the invariant before adding a new test.
- [ ] Remove obsolete assertions created by the change; do not only append more coverage.
- [ ] Keep browser assertions semantic and interaction-oriented.
- [ ] Keep WebKit coverage intentionally small.
- [ ] Avoid milestone/ticket/correction filenames.
- [ ] Do not grow the frozen legacy PostgreSQL acceptance harnesses; add focused integration files instead.
- [ ] Run `./scripts/check-test-architecture.sh`.
- [ ] Run the relevant unit tests and type/lint checks.
- [ ] Run PostgreSQL/browser acceptance when the change touches those contracts.
- [ ] Leave no temporary fixtures, traces, generated outputs or migration mutations in the worktree.

## Non-goals

Atodotren does not target a particular global coverage percentage, one test per function, one test per component, or snapshot coverage of the UI. More tests are not automatically safer. The suite should remain small enough that a failing test provides a precise, actionable signal.

## Database transfer benchmark

The independent Database transfer audit workflow runs on pushes and pull requests using an isolated PostgreSQL 18 container and real production ingestion and maintenance code. Run locally with `npm ci` and `bash scripts/database-transfer.sh` (Docker required). No Neon, external feeds or production credentials are used.

The versioned synthetic workload has 1,151 scheduled trips, 13 stops per trip and 24 simulated 30-second ingestion cycles per scenario: empty overnight snapshots, overnight route alerts, and twelve circulating trains with both real-time feeds. A separate three-cycle maintenance workload runs after ingestion. Static import, migrations and calibration are outside the measured window. The fixture date tracks the database's current date solely to respect the immutable partition guard; schedules and clock progression are deterministic.

The TCP proxy counts actual plaintext PostgreSQL protocol bytes in each direction and DataRow messages/bytes; a real-query calibration verifies the measurement. `pg_stat_statements` supplies execution counts and top statements by rows affected or returned, not exact per-query bytes. The JSON report includes each cycle (first/cold vs later/warm), SQL statistics and functional ingestion counters. The GitHub Actions job summary shows aggregate results and the report artifact is retained for 30 days. The synthetic projection is not a Neon invoice and excludes TLS, TCP/IP, other clients and provider-specific overhead.

The committed `tests/fixtures/database-transfer-baseline.json` preserves the unoptimized reference from two independent green runs with identical measurements. The job fails on byte ceilings (5% headroom with a small minimum tolerance for protocol overhead), on any increase over the structural row or SQL-call ceilings, or on functional/measurement errors. The report compares current egress to the original reference. Preserve that reference, lower ceilings with verified optimizations, and explicitly version fixture changes rather than silently changing the workload. Successful PostgreSQL persistence, matching, absence of spooling and proxy calibration remain mandatory. The initial ingestion reference is unchanged. The optimized ingestion ceilings are recorded separately from reference values. The extended, separately labeled workload measures explicit finalization of one previous service day with 1,151 scheduled journeys and real synthetic evidence, six minute-equivalent Telegram maintenance iterations, reporting/digest operations via the real reporting role and fake HTTP transport, and an actual built Next.js server with the real web reader role. Web samples distinguish startup/idle, cold and immediate repeated requests for landing, live, history, heatmap and current-day matrix. These are diagnostic samples, not a 24-hour idle observation or a provider billing estimate. The additional-service reference is committed separately in `tests/fixtures/database-transfer-services-baseline.json`, using two independent runs. Finalization and Telegram enforce structural and byte ceilings; the web scenario requires HTTP 200 on all tested endpoints while its successful transfer reference is collected separately. Web HTTP failures are explicitly recorded with their response status and separate wire samples and fail CI. The earlier diagnostic reference is retained for provenance, not used as an exception. The real web login must retain its private-schema and private-table restrictions while reading public hourly histogram views. The audit continues across independent endpoints to expose existing production defects without changing product code; static import transfer, month sealing and longer rollover workloads remain outside this benchmark. No product behavior is modified by the audit.

## Database storage and worker resource references

Independent workflows run on pushes and pull requests using disposable PostgreSQL 18 and real worker code. Locally run `bash scripts/local-resource-audit.sh database-storage` or `bash scripts/local-resource-audit.sh worker-resource` after `npm ci`. The original transfer workload and budgets remain unchanged. The new workload is versioned independently.

Storage records physical application and database bytes by stage, schema, table family and partition, with separate heap/index/TOAST bytes and exact row counts. It imports the 1,151-trip timetable, ingests and finalizes three partial synthetic days (24 cycles each, 12 trains, changing delays), probes the existing retention planner with a 20-second diagnostic timeout, and imports a distinct second static version. In a separate disposable database with the same timetable but one train and one cycle, it measures successful authorized raw-partition drops and live-state cleanup. The main workload timeout is explicitly diagnostic, not a successful deletion. No production retention policy is changed; unsealed canonical detail is not deleted. The partial days do not predict actual full-day growth. Blockers are reported, not bypassed. The transfer maintenance reference explicitly injects a pre-closure time to avoid runner-clock/DST-dependent closure; closed-day processing is measured separately. Original transfer budgets are unchanged.

Worker resources are measured in a fresh Node process for static import, empty/alert-only snapshots, 12 stable trains and 12/60/120 rotating trains. Protobuf fixture generation is outside the measured CPU interval; real decode, matching, normalization, compression and PostgreSQL persistence remain inside. Reports record process CPU, wall time, per-cycle samples, memory before/after GC, sampled peak and process-lifetime maximum RSS, candidate cache size and existing phase wall durations. PostgreSQL CPU and Raspberry Pi-specific performance are not measured. Hosted runner timings/RSS are diagnostic references, not hard ceilings; preserve original samples with commit and run provenance before optimization. Both jobs enforce functional workload assertions and publish JSON/Markdown reports.

Both original references are committed in `tests/fixtures/database-storage-baseline.json` and `tests/fixtures/worker-resource-baseline.json`, from two independent green push/PR runs at `d4d7446`. Each report compares physical application bytes to the maximum reference stage, CPU to the two-run mean, and RSS to the two-run maximum. Keep these original samples immutable; new workload versions require explicitly separate references. Numeric resource comparisons are diagnostic, with functional assertions mandatory. Storage planner timeout is explicitly recorded and does not imply successful full-workload reclamation.

## Intensive storage study

`Database storage deep study` is manually dispatchable after it exists on the default branch. The current audit branch has a narrow push path trigger for first execution and diagnostic fixes. Run locally with `bash scripts/local-resource-audit.sh database-storage-deep`. It uses a fixed November 2026 month, 30 verified timetable days, 12 trains and one real ingest cycle per day (not a full-day realtime sample). Only the disposable database's two partition creation functions have their wall clock injected for the simulated date; their relative guards, all other SQL, retention checks, and tracked migrations are unchanged. The per-day finalization SQL matches the worker sequence without premature auto-sealing. Reports include day 1/7/30 storage, column widths and empty histograms, index sizes and scans, EXPLAIN ANALYZE BUFFERS JSON and function counters, actual month sealing, ordinary and full vacuum on the contribution table, and bounded authorized retention attempts. Timeouts/blocked attempts are reported, never bypassed. No production changes or absolute timing gates.

Retention checksum reuse is verified in the storage probe against the legacy per-evidence predicate for an intact day and a deliberately mismatched verification checksum (rolled back). The intensive diagnostic retains the legacy predicate as a comparison, and measures the current production planner independently. No persistent checksum cache or retention bypass is introduced.

Schedule histograms retain their exact integer[] values; native PGLZ compression is induced by a smaller TOAST target. The storage audit requires both empty and nonempty 72-bin histograms, actual physical savings for zero arrays, and unchanged verification hashes. Existing tuples are not rewritten by the compression-settings migration; the reported savings refer to newly written tuples.

Daily schedule contributions are range-partitioned by service month. The transactional migration copies prior rows without rerunning classification, preserves the identity sequence, recreates foreign keys and logical uniqueness, and keeps statement-level classification compaction. Sealing reclaims an empty month child only with an exclusive NOWAIT lock and after a verified seal; another algorithm version's rows prevent truncation. An explicit already-sealed retry can reclaim a busy partition. The intensive study asserts physical reclamation and verifies 30 real finalized days. Existing database upgrades need temporary free space for the copy; no production migration is executed by these audits.

The initial TOAST-only experiment did not reduce the 312-byte histogram and was superseded by a lossless sparse array representation: the physical array keeps 72 positions but uses NULL for zero bins, with an explicit representation marker. Read views restore zeros and preserve original column order and checksums; existing rows are not rewritten. Daily and classified monthly storage use the compact representation. The storage audit measures physical arrays and checks logical bin count, observation totals and verification hashes.

Classified monthly schedule facts are now the only facts written for new seals. The previous three relations are read-compatible aggregate views; the seal transaction compacts before verifying the old row-count/opportunity/checksum contracts. Historical scopes are removed from the legacy backing tables only if their full original checksum serialization matches the derived data; otherwise the original scope remains authoritative. The intensive audit preserves the original 30-day reference and requires the exact same legacy monthly checksum and row count with zero new legacy rows. A failed verification rolls back the compaction and deletion together.

A separate upgrade database applies only migrations 0001–0024 from a copied inventory, creates a genuinely sealed month plus open contributions, and seeds one deliberately unmatched legacy scope. It then applies all pending migrations and checks exact open-day, verified historical and unmatched historical checksums, retained identity values, removal of only equivalent legacy rows, and fallback preservation. This is outside the three-day measurements. The deep retention attempt drops raw evidence before canonical detail.

The upgrade probe also reads all schedule compatibility views using the actual ingest-writer and backup-reader roles. Only the pure histogram aggregate is granted to preserve previous read access; no private schema or mutation privileges are added to the web role.

### Free-plan pilot raw retention

The disposable storage probe exercises the real worker role before and after the
24-hour verified-day grace, including unverified service dates and unselected
observations on either side of journey closure. Only a verified frozen snapshot
can release those observations. It compares canonical and
daily aggregate fingerprints across the pruning transaction. After the immutable
three-day reference stages, a separate measurement prunes all eligible raw
families and verifies preservation of operational summaries. The historical upgrade fixture
checks raw partition fingerprints across the binary hash conversion, as well
as 32-byte digests and four-byte bounded categories. Runtime retention is
opt-in; these CI jobs never use the production database. Preserve the existing
reference workloads and all transfer budgets.

### Lossless historical representation study

The three-day storage audit and the existing 30-day deep study additionally compare equally packed temporary copies of hourly aggregates and daily schedule contributions. Index bytes and dictionary bytes are included, and every reconstructed column (including numeric scale and NULLs) must match the source row. Candidates are sparse hourly histograms, narrower daily counters, normalized schedule identities, exact singleton/empty contribution elision with a full-row fallback, and dictionary-encoded labels. No product schema is modified. The integer/smallint trials measure the current data, not a proof of future range safety. Monthly consolidation still follows the existing verified seal contract. No production migration is included in this study.

Hourly aggregate storage uses sparse histograms and 32-bit bounded counters behind read-compatible views. The upgrade migration compares every original JSON row before removing the old physical relation, preserves foreign keys and indexes, and rebinds dependent API/reporting views. The upgrade fixture checks exact daily checksums for both open and sealed history. The storage study continues to compare the original dense logical representation with equally packed candidate copies and additionally records the actual physical backing tables. Overflow is rejected transactionally, not truncated. The web role retains private-schema isolation and receives only execute permission on the pure histogram decoder.

Daily schedule facts now share immutable timetable slots. The original logical view and verified seal decode the same projection, preserving order, values, exact numeric scale and original IDs. New writes stage the unchanged three aggregate SELECTs and calendar classifier in a transaction-local table before set-based dictionary insertion. Single-opportunity facts elide only exactly reconstructible fields; unusual values and multi-observation facts retain full statistics. Range overflow aborts instead of truncating. The migration compares the full legacy JSON row multiset before dropping the old table. The storage audits compare actual backing relations (including dictionary indexes) against a packed copy of the pre-normalization logical layout; individual prototype results remain in the earlier CI artifacts. Monthly seal and canonical retention policy remain unchanged.

The encoder probe checks exact underflow/overflow histogram bins, multi-observation fallback, preservation of a noncanonical numeric scale and a legacy NULL histogram bin, and an empty contribution. A counter overflow must fail with SQLSTATE 22003. The upgrade probe also recomputes a previously verified open day through the actual worker role and compares the pre-upgrade logical values excluding regenerated IDs, then rolls back. These probes are isolated to the disposable databases.

### Canonicalization transfer study

A separate diagnostic at the end of the existing disposable transfer audit runs 12 trains, 24 changing-prediction cycles and repeated forced replays, with older/equal historical capture insertions. It measures the real canonicalizer and test-only query adapters for batched stop updates and a validated prefix checkpoint, independently and together. The checkpoint uses exact timestamp/id cursors and a SHA-256 digest of the complete prefix in a repeatable-read transaction; any mismatch falls back to full evidence. It deliberately caches raw rows and still runs the complete reducer: this measures wire savings, not bounded incremental reducer CPU. The batch adapter performs one typed set-based update per journey. Every candidate must match the baseline report (excluding duration) and every logical canonical row (excluding operational revision and updated_at), including the late-row fallback. Variants replay sequentially after the baseline on the same evidence, so timing is diagnostic and not a concurrency or changed-row write benchmark. Changed stop counts are measured from the baseline before/after snapshot. No production code, migrations, retention, existing workloads or byte ceilings are changed.

Version 2 of the canonicalization study uses a disposable outer transaction and per-journey savepoints for each candidate, so every variant starts with the same committed canonical rows. Only the last candidate commits after exact comparison. It adds selective batched updates (with the original effective first-presence and repair rules), verifies the physical count of changed stop rows for non-cancellation replays, compares logical snapshots including revision but excluding updated_at, validates dirty scope identities, and explicitly exercises a skipped stop and a cancellation. This is a stronger same-input correctness and write-count comparison, not a concurrency benchmark; the version 1 reference is retained in its CI run. The production implementation remains unchanged.

Version 3 adds a separate bounded-state reducer prototype. It retains pre-cancellation stop state, counters, provenance winner, and a validated prefix cursor rather than raw evidence; reads in pages of 128, caps cached entries and serialized checkpoint size, and uses an exact-prefix digest with repeatable read. It compares all reducer fields and the original full-array provenance calculation against a full replay oracle. The fixture grows by 12,000 additional raw rows, exercises cold restart and LRU eviction and requires no reads on a validated unchanged history. This does not yet integrate the checkpoint into production canonicalization or solve late-only discovery, repair or concurrent mutations. Serialized bytes are not V8 heap/RSS; CPU and RSS include the reference oracle in the same process, and the digest itself still scans history on PostgreSQL. All experiments use disposable CI only.

Version 4 additionally creates 120 actual synthetic journeys with 36,000 extra predictions and measures two fresh Node processes with a 64 MiB old-space limit, one running full reduction and one bounded reduction. Each performs cold and warm replays with the same input; the oracle is outside this measurement. Reports include sampled heap, process maximum RSS, post-GC memory and rows fetched. This is a reducer-only local benchmark, not a Raspberry hardware measurement or a full worker memory guarantee. It keeps both the 128-row page bound and the 1 MiB serialized checkpoint budget; any eviction merely causes replay. No production code is changed.

The canonical stop writer now uses bounded batches of at most 128 stops and a NULL-safe comparison of all effective logical fields, preserving first presence, repair metadata and mandatory repair writes. Unchanged stop rows keep their previous updated_at; journey-level freshness is unchanged. The diagnostic adapter expands the real new writer's payload into the exact old SQL for the reference, and executes the real product SQL unchanged for the selective variants. The same starting snapshots and report equality checks remain in force. No checkpoint is enabled in product code by this commit.

Version 5 compares a disposable statement-level transactional evidence version ledger against full checksum reads. It measures the actual current 120-train ingest twice (12 cycles per workload), including extra WAL, shared blocks, PostgreSQL execution time and wire bytes, and then compares version lookup to hash validation. It verifies append, late capture, mutation and rollback invalidation. The candidate uses a deliberately conservative independent capture/id maximum and a global mutation epoch; it is not a product migration and does not claim complete concurrent/partition-DDL coverage. A production design must avoid per-evidence version writes, handle retention and service-date backfill, and prove that the added ingestion work is smaller than the removed read work. No existing budgets are weakened.

The product provenance selector now visits each observation once and retains only its winning observation and the provided-date flag, with the original stable tie order. The unit test covers a streamed iterable, exact/fallback precedence, idempotency-key ties and the provided-date union. Canonicalization also avoids returning unused INSERT identities and selects only stop sequence and scheduled arrival time for reduction. Neither optimization adds a cache or a migration.

The version ledger study also compares the same existing evidence-state decisions followed by bounded multi-row raw INSERTs of at most 128 rows (test adapter only), with and without the ledger trigger. This amortizes the trigger across a feed and groups ledger upserts by journey. The adapter flushes in the original poll transaction before the poll INSERT/COMMIT and discards buffered rows on rollback. Both grouped and ungrouped controls must retain identical reported evidence counts. Read/write amplification is reported independently; the ledger is not enabled in the product and is not yet a complete late-discovery/retention solution.

Raw realtime evidence persistence now groups accepted observations into at most 128 rows per INSERT. Per-key evidence_state decisions still run in original order, and all raw writes, state decisions and the poll commit remain atomic. There is no cross-poll buffer, no schema migration, and no version ledger in production. The version study splits the actual production writer's bound parameters into the original single-row SQL for its historical control; grouped variants use the exact product path. The focused transactional probe compares all raw columns except generated IDs (preserving input/tie order), dedup state and poll counts from identical starting snapshots, and checks rollback on a failing raw batch.

The transactional version diagnostic now uses the exact maximum (capture timestamp, observation ID) tuple rather than independent maxima. A separate local-only probe runs real overlapping reader/writer transactions and commits, validates equal-timestamp appends and late commits, observes the atomic mutation epoch, and reproduces the retention parent/child NOWAIT locks and DROP/recreate on an empty partition. A checkpoint reader must obtain the parent ACCESS SHARE lock before reading partition identity in its snapshot. The ledger remains experimental: direct child DML, backfill, ledger lifetime and product integration are not yet certified.

The version diagnostic additionally compares exact indexed prefix cardinality, full prefix digest, and ledger lookup on the same 120 keys, before and after 36,000 appended observations. Each strategy takes the same repeatable-read snapshot and parent ACCESS SHARE lock; the test alternates order and captures EXPLAIN ANALYZE BUFFERS for count validation. A count is only sufficient in an append-only prefix with an atomically invalidated mutation epoch and partition identity; this experiment does not authorize direct DML or weaken any retention guards. The no-ledger variant avoids per-insert bookkeeping, but still scans matching index/heap tuples. Measurements determine which mechanism is worth integrating.

Migration 0037 introduces a single compact evidence version per resolved journey, seeded from existing raw rows, with exact tuple ordering and transaction-scoped append/mutation invalidation. Versions are equality tokens, never row counts or time ordering. The original ingest statement and the newer grouped writer both work; the normal discovery path uses the same ledger, including late-only evidence, and stores the processed token in the existing journey UPDATE. Closure waits for pending evidence versions. Old schema compatibility is retained for the historical upgrade fixture. Verified history is not rewritten. Raw retention removes orphaned ledger entries under its existing parent lock. Runtime DML is through the parent; direct child DML by a privileged administrator is not a supported write path. The earlier diagnostic uses independent trigger controls on isolated dates, disabling the real insert trigger for that study only. No cache is enabled by this commit; the bounded reducer will build on this contract.

The maintenance process now uses the real bounded canonical checkpoint cache. It retains only pre-cancellation reduction state, provenance winner, first/last metadata, exact cursor and version/topology/partition identity. Every cold or incremental read is keyset-paginated to 128 rows in one repeatable-read transaction; 128 entries, 256 stops per retained entry and 1 MiB serialized accounting bound prevent unbounded cache growth. A topology mismatch replays against actual materialized stops. Repairs bypass the cache, finalization evicts it, and any database restore requires restarting the maintenance process. The full replay remains the independent CLI/reference path and the fallback for the historical schema. The diagnostic compares the real checkpoint path with original canonical rows and counters, including normal discovery of a late-only row, and reports actual cache bytes. No production deployment is made by this branch.

Schema capability detection is cached per database Pool (weakly referenced); a failed detection is retried and a rolling migration requires the worker to reconnect/restart. This avoids two extra round trips during every unchanged maintenance cycle. Existing transfer budgets remain unchanged.

The isolated 64 MiB Node memory probe now executes the actual canonicalizer, including its canonical writes, rather than only the reducer prototype. Both modes start from the same committed rows using outer transactions and per-key savepoints; cold/warm runs compare SQL fingerprints of every canonical row (excluding updated_at) and full semantic reports. Peak heap/RSS, wire bytes, CPU, page sizes and retained cache accounting are measured around the actual canonicalizer, outside the independent fingerprint. The historical reducer-only measurements remain in earlier CI artifacts.

## Runtime ownership after the Rust cutover

Rust is the production ingestion and automatic maintenance implementation. Native runtime regression is the single automated functional suite for its component contracts; individual obsolete experimental workflows and prototype implementations are removed. Native packaging, production profile, public-feed replay, dependency audit, archive interoperability and resource soak remain separate. Existing TypeScript differential/reference tests and transfer/storage baselines are explicitly historical controls (and still exercise auxiliary services); do not interpret their green status as measurements of native runtime performance. Keep the original references unchanged while introducing versioned native measurements. No coverage may be dropped merely because its old test was written in TypeScript.

The native resource and database audit runs the real worker and maintenance binaries against a disposable PostgreSQL instance and measures per-service protocol bytes and physical allocated relation growth, alongside RSS/PSS/CPU and semantic parity. The historical TypeScript and Rust measurements are frozen in `tests/fixtures/native-soak-baseline.json`, from successful run 49252881269; native CI no longer executes the TypeScript daemons in this workload. Exact row counts and semantic digests are enforced against the reference. Worker wire budgets have conservative initial headroom of 10% + 1 KiB; total physical relation growth has 20% + 1 MiB. Maintenance wire/CPU and RSS are diagnostic until repeated runs establish variability. Legacy wire budgets remain enforced separately for the auxiliary/reference workloads. Fixture import, drain checks and snapshot queries are excluded from wire metering. No provider billing estimate is implied.

The isolated worker resource audit now executes the actual Rust ingestion binary for night-empty, night-alert-only, stable and rotating workloads of 12/60/120 trains. Static import is still measured in TypeScript. Workload v2 uses loopback HTTP and all three feeds each cycle, with exact durable poll counts, response bytes, matching and spool checks. GNU time measures child-process CPU and maximum RSS, not PostgreSQL or the fixture server. The old v1 Node baseline remains immutable and is not treated as an equivalent comparison.

HTTP acquisition now checks explicit independent expected outcomes, response bytes, retries, status and per-attempt archive observations instead of running the TypeScript HTTP client. Decoder, normalization and temporal matching now use eight immutable full-output contract references (including streamed normalization) from successful differential assertions on AMD64 and ARM64 in run 49258198065. Fixture generation uses the upstream protobuf binding directly; the temporal tie instant is fixed independently. Expectations are never generated by the runtime under test. Change contracts only through an explicitly reviewed fixture/semantic change.

The native analytics regression seeds committed evidence with Rust and exercises native canonicalization, closure, aggregation, finalization and retention. Scheduler expectations are explicit Madrid/DST cases rather than a TypeScript scheduler execution. Local PostgreSQL wire measurements and allocated storage snapshots cover the completed-day workload, including successful and rejected retention and the scoped-timeout recovery; these measurements are diagnostic and do not replace the longer historical storage/transfer reference workloads yet.

The three-day storage audit and separate one-train retention probe now seed committed historical evidence through the Rust fixture entry point and run the actual native maintenance and finalization functions at deterministic instants. Physical storage, logical histograms, checksums, watermark comparison, authorized deletion, retention edge cases and upgrade checks are preserved. The audit-only Rust connector permits only the explicitly named local disposable databases. Pre-0033 schema upgrade seeding deliberately remains the historical compatibility fixture, because the production runtime requires the versioned schema. Storage workload v2 compares the old immutable TS allocation reference only diagnostically; do not treat fixture snapshots as metered wire traffic.

The existing database transfer audit now measures Rust for the 24-cycle night-empty, night-alert and running scenarios, three maintenance cycles and single historical finalization. The isolated audit HTTP loop uses the same fixed logical clock/cadence as the old fixture and an acknowledgement after every cycle to prevent cross-cycle metering. This clock is inaccessible to production service configuration. Maintenance samples cover all three cycles together. Historical TS protocol budgets are retained as diagnostics, while Telegram retains its enforced ceilings and web retains HTTP acceptance. Native budgets for this workload are now enforced from repeated measurements in runs 49263780711 (the native scenarios succeeded before a subsequent web-seed error) and 49265266019 (entire transfer audit passed); see `tests/fixtures/native-transfer-baseline.json`. The two sets of SQL call and row counts agree exactly. Byte ceilings use the observed maximum +5% +1 KiB (64 bytes for warm means). The existing native soak limits still apply. The canonicalization comparative study remains a historical TS reference until independently replaced. Telegram/web fixtures are seeded with Rust, and the previous service day now passes native closure and aggregation before measured finalization, as in production.

The SQLite spool regression no longer runs the TypeScript queue. It asserts complete expected FIFO payloads, duplicate responses, counters, expiry, capacity rejection and vehicle shedding, including restart of independent native processes. No runtime-generated result is used as the expected answer.

The canonicalization transfer study now measures native committed replay on the real disposable schema. It retains late/equal capture discovery, skipped/canceled status, long history (12,000 additional rows), exact no-op snapshots, open journey watermarks, real product ledger concurrency, and partition lock/identity checks. Retired TS-only strategy simulations, candidate trigger and memory studies are recoverable in the previous Git revision. The dedicated native regression retains the differential replay/persistence coverage while those contracts are consolidated; this transfer study measures cold native processes and in-process no-op discovery, not warm cross-cycle checkpoint performance.

The existing Compose smoke now builds the audit Rust image and starts the actual worker and one-shot maintenance on an isolated local database. Linux host networking plus randomly assigned loopback ports preserves the native audit endpoint allowlist. It verifies startup dependencies, real outage/replay, restart, native doctor and maintenance, retained manual retention planning, Madrid payload filtering and fake Telegram delivery/restart. The auxiliary Node container inspects SQLite read-only; it no longer runs ingestion.

The retired TypeScript automatic maintenance implementation, CLI dispatch/configuration, package export and reference Compose service have been deleted. Native scheduler/analytics regression covers the Madrid windows, retry, retention, SQL failures and timeout restoration; native packaging and active SQL shutdown tests cover termination; native concurrent soak covers independent processes. Unit tests for manual aggregate/finalize/retention commands remain. Both historical daemons have now been removed; only lower-level fixture and manual administrative implementations remain.

Public-feed replay now uses a single native runtime and disposable database. Captured input digests, exact poll counts, durable evidence, payload byte lengths/checksums, complete drain, evidence watermarks and idempotence in a second independent process are checked. Only aggregate counts/digests are exported. The synthetic integrated worker fixture retains deterministic counts, forced outage and replay, and transaction rollback checks; timing is diagnostic. The real corpus changes between runs, so it is not compared to a frozen output hash.

The retired TypeScript ingest service, CLI and manual replay command, reference Compose overlay, and old TS-only manual acceptance launchers have been removed. The historical schema fixture now directly constructs deterministic batches without a service loop or spool; this also supports the optional deep storage audit with its simulated partition clock. Native public-feed replay and resource/Compose tests replace the old acceptance launchers. The native spool test exercises commit/ack interruption and replay on restart for all three feed types; no TypeScript rollback is exercised.

The seven database integration launchers share a single allowlisted disposable PostgreSQL harness (`experiments/rust-worker/with-postgres.sh`). CI compiles npm fixtures and Rust once per architecture instead of rebuilding for every subsystem; lint is owned by Repository CI. The small legacy launchers delegate to the same harness for existing local commands and contain no fixture logic.
