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

Use for deterministic TypeScript logic in the remaining auxiliary and administrative services. Native component contracts belong to Rust unit tests and the native runtime regression suite.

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

Worker resources are measured in a fresh Node process for static import and in native processes for empty/alert-only snapshots, 12 stable trains and 12/60/120 rotating trains. Protobuf fixture generation is outside the measured CPU interval; real decode, matching, normalization, compression and PostgreSQL persistence remain inside. Reports record process CPU, wall time, per-cycle samples, sampled peak and process-lifetime maximum RSS and existing phase wall durations. PostgreSQL CPU and Raspberry Pi-specific performance are not measured. Hosted runner timings/RSS are diagnostic references, not hard ceilings; preserve original samples with commit and run provenance before optimization. Both jobs enforce functional workload assertions and publish JSON/Markdown reports.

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

The current native study measures committed replay, SQL wire traffic, no-op discovery, late/equal captures and version-ledger concurrency on the disposable PostgreSQL schema. Historical candidate studies and Node memory benchmarks are no longer maintained as executable alternatives; their results remain in Git and CI artifacts.

Migration 0037 owns the transactional evidence-version ledger. Versions are equality tokens, not counts or timestamps. Late writes and mutations invalidate the token, closure waits for pending versions, and retention removes orphaned entries under the existing parent lock. Checkpoint replay retains bounded reduction state and validates version, topology and partition identity; cold and incremental reads are keyset-paginated. The separate native regression checks full replay state, cursor, provenance, checkpoint reuse/invalidation and complete canonical rows, including no-op and interruption boundaries. Administrative repair/rebuild and historical schema fixtures retain their own coverage.

## Runtime ownership after the Rust cutover

Rust is the production ingestion and automatic maintenance implementation. Native runtime regression is the single automated functional suite for its component contracts; individual obsolete experimental workflows and prototype implementations are removed. Native packaging, production profile, public-feed replay, dependency audit, archive interoperability and resource soak remain separate. Native component acceptance uses explicit expected results and immutable output contracts, not an executing TypeScript oracle. Historical transfer/storage baselines are diagnostic controls; auxiliary services and historical SQL schema fixtures have separate tests. Keep the original references unchanged while introducing versioned native measurements. No coverage may be dropped merely because its old test was written in TypeScript.

The native resource and database audit runs the real worker and maintenance binaries against a disposable PostgreSQL instance and measures per-service protocol bytes and physical allocated relation growth, alongside RSS/PSS/CPU and semantic parity. The historical TypeScript and Rust measurements are frozen in `tests/fixtures/native-soak-baseline.json`, from successful run 49252881269; native CI no longer executes the TypeScript daemons in this workload. Exact row counts and semantic digests are enforced against the reference. Worker wire budgets have conservative initial headroom of 10% + 1 KiB; total physical relation growth has 20% + 1 MiB. Maintenance wire/CPU and RSS are diagnostic until repeated runs establish variability. Legacy wire budgets remain enforced separately for the auxiliary/reference workloads. Fixture import, drain checks and snapshot queries are excluded from wire metering. No provider billing estimate is implied.

The isolated worker resource audit now executes the actual Rust ingestion binary for night-empty, night-alert-only, stable and rotating workloads of 12/60/120 trains. Static import is still measured in TypeScript. Workload v2 uses loopback HTTP and all three feeds each cycle, with exact durable poll counts, response bytes, matching and spool checks. GNU time measures child-process CPU and maximum RSS, not PostgreSQL or the fixture server. The old v1 Node baseline remains immutable and is not treated as an equivalent comparison.

HTTP acquisition now checks explicit independent expected outcomes, response bytes, retries, status and per-attempt archive observations instead of running the TypeScript HTTP client. Decoder, normalization and temporal matching now use eight immutable full-output contract references (including streamed normalization) from successful differential assertions on AMD64 and ARM64 in run 49258198065. Fixture generation uses the upstream protobuf binding directly; the temporal tie instant is fixed independently. Expectations are never generated by the runtime under test. Change contracts only through an explicitly reviewed fixture/semantic change.

The native analytics regression seeds committed evidence with Rust and exercises native canonicalization, closure, aggregation, finalization and retention. Scheduler expectations are explicit Madrid/DST cases rather than a TypeScript scheduler execution. Local PostgreSQL wire measurements and allocated storage snapshots cover the completed-day workload, including successful and rejected retention and the scoped-timeout recovery; these measurements are diagnostic and do not replace the longer historical storage/transfer reference workloads yet.

The three-day storage audit and separate one-train retention probe now seed committed historical evidence through the Rust fixture entry point and run the actual native maintenance and finalization functions at deterministic instants. Physical storage, logical histograms, checksums, watermark comparison, authorized deletion, retention edge cases and upgrade checks are preserved. The audit-only Rust connector permits only the explicitly named local disposable databases. Pre-0033 schema upgrade seeding deliberately remains the historical compatibility fixture, because the production runtime requires the versioned schema. Storage workload v2 compares the old immutable TS allocation reference only diagnostically; do not treat fixture snapshots as metered wire traffic.

The existing database transfer audit now measures Rust for the 24-cycle night-empty, night-alert and running scenarios, three maintenance cycles and single historical finalization. The isolated audit HTTP loop uses the same fixed logical clock/cadence as the old fixture and an acknowledgement after every cycle to prevent cross-cycle metering. This clock is inaccessible to production service configuration. Maintenance samples cover all three cycles together. Historical TS protocol budgets are retained as diagnostics, while Telegram retains its enforced ceilings and web retains HTTP acceptance. Native budgets for this workload are now enforced from repeated measurements in runs 49263780711 (the native scenarios succeeded before a subsequent web-seed error) and 49265266019 (entire transfer audit passed); see `tests/fixtures/native-transfer-baseline.json`. The two sets of SQL call and row counts agree exactly. Byte ceilings use the observed maximum +5% +1 KiB (64 bytes for warm means). The existing native soak limits still apply. Telegram/web fixtures are seeded with Rust, and the previous service day now passes native closure and aggregation before measured finalization, as in production.

The SQLite spool regression no longer runs the TypeScript queue. It asserts complete expected FIFO payloads, duplicate responses, counters, expiry, capacity rejection and vehicle shedding, including restart of independent native processes. No runtime-generated result is used as the expected answer.

The canonicalization transfer study now measures native committed replay on the real disposable schema. It retains late/equal capture discovery, skipped/canceled status, long history (12,000 additional rows), exact no-op snapshots, open journey watermarks, real product ledger concurrency, and partition lock/identity checks. Retired TS-only strategy simulations, candidate trigger and memory studies are recoverable in the previous Git revision. The dedicated native regression checks independent replay/persistence contracts; this transfer study measures cold native processes and in-process no-op discovery, not warm cross-cycle checkpoint performance.

The existing Compose smoke now builds the audit Rust image and starts the actual worker and one-shot maintenance on an isolated local database. Linux host networking plus randomly assigned loopback ports preserves the native audit endpoint allowlist. It verifies startup dependencies, real outage/replay, restart, native doctor and maintenance, retained manual retention planning, Madrid payload filtering and fake Telegram delivery/restart. The auxiliary Node container inspects SQLite read-only; it no longer runs ingestion.

The retired TypeScript automatic maintenance implementation, CLI dispatch/configuration, package export and reference Compose service have been deleted. Native scheduler/analytics regression covers the Madrid windows, retry, retention, SQL failures and timeout restoration; native packaging and active SQL shutdown tests cover termination; native concurrent soak covers independent processes. Unit tests for manual aggregate/finalize/retention commands remain. Both historical daemons have now been removed; only lower-level fixture and manual administrative implementations remain.

Public-feed replay now uses a single native runtime and disposable database. Captured input digests, exact poll counts, durable evidence, payload byte lengths/checksums, complete drain, evidence watermarks and idempotence in a second independent process are checked. Only aggregate counts/digests are exported. The synthetic integrated worker fixture retains deterministic counts, forced outage and replay, and transaction rollback checks; timing is diagnostic. The real corpus changes between runs, so it is not compared to a frozen output hash.

The retired TypeScript ingest service, CLI and manual replay command, reference Compose overlay, and old TS-only manual acceptance launchers have been removed. The historical schema fixture now directly constructs deterministic batches without a service loop or spool; this also supports the optional deep storage audit with its simulated partition clock. Native public-feed replay and resource/Compose tests replace the old acceptance launchers. The native spool test exercises commit/ack interruption and replay on restart for all three feed types; no TypeScript rollback is exercised.

The seven database integration suites use a single allowlisted disposable PostgreSQL harness (`tests/native-runtime/with-postgres.sh <suite>`). CI compiles npm fixtures and Rust once per architecture instead of rebuilding for every subsystem; lint is owned by Repository CI.

Persistence, static indexing, incident transitions, closure, replay/checkpoints, canonical stop writes and canonicalization now have independent expected-state contracts. SQL fixture rows are inserted directly where a test concerns database-owned behavior (such as service-date backfill and reporting boundaries). Native regression is responsible for worker acquisition, outage recovery and incident handling. The administrative SMTP/heartbeat test and spool inspection remain available in TypeScript; the retired HTTP acquisition client, static cache, incident tracker and spool replay implementation do not.

Historical upgrade/deep-storage fixtures use native static-index and normalization against the fixture timetable, then insert exactly one immutable running snapshot with the physical column types of the schema under test. They retain the original seal/checksum requirements; they are not alternate ingestion implementations. Decoder, matcher, normalization and persistence TypeScript modules and their duplicated tests are removed; the native normalization suite explicitly retains extended service days and both day-wrap anomaly thresholds. The auxiliary doctor has a focused read-only spool inspection test; Rust alone creates, expires and mutates spool entries.

The retired GTFS realtime npm workspace is no longer built or installed. The fixture encoder uses the upstream protobuf binding directly; notification testing and read-only spool inspection live with the administrative commands. No Node ingestion engine remains.

## Native Telegram migration

The existing native regression workflow runs the Telegram transport contract against a loopback-only fake Bot API on AMD64 and ARM64. It asserts exact request bodies, response/error metadata, chat-scoped registration, webhook rejection, UTF-16 message limits and no implicit resend. Rust additionally bounds response bytes and refuses redirects. The transport comparison uses three fresh processes per runtime, identical request sequences and /usr/bin/time for CPU/peak RSS; it is diagnostic and does not measure a full daemon. Pure delivery/backoff, authorization and Madrid digest policy have focused Rust unit contracts. Existing TypeScript tests remain authoritative for the live service until the complete native daemon passes acceptance. No real Telegram credentials or PostgreSQL are needed by this component test. See [the backend roadmap](docs/BACKEND_ROADMAP.md).

The native Telegram state contract uses the existing disposable PostgreSQL harness and the real atodotren_telegram login. Prepared statements are per connection, with a session advisory lock and monotonic checkpoint; the test verifies idempotent delivery markers across a fresh process, opaque callback expiry, hourly resource sample gating and security-definer pruning. It does not modify migrations or the deployed daemon. The complete native service must still verify reconnect/reacquire and delivery orchestration under outage.

Native report acceptance seeds actual historical evidence and finalizes it with Rust, then reads the same PostgreSQL reporting views under the Telegram role. Compare the constructed reports and parser results with the existing TypeScript implementation until the migration is complete; independent assertions require verified nonempty aggregates, real lookups and measured growth. Driver-specific raw bigint and timestamp encodings are normalized only at the comparison boundary. The native reader uses a bounded session and prepared static SQL, with no change to the reporting views or privileges.

Telegram presentation is compared byte-for-byte against the current TypeScript formatter for native report output and focused resource, active/recovered incident, live train and HTML-escaping examples. The native formatting helpers retain UTF-16 transport limits and match Madrid local time and the existing decimal presentation. This is a migration-only comparison; the final implementation will own independent expected messages.

The report and command fixture now also checks callback dispatch across separate processes, bounded ambiguity selections and Linux resource sampling without Docker privileges. Rankings resolve otherwise equal punctuality and sample count by stable entity ID in both runtimes, rather than depending on PostgreSQL's unspecified tie order.

The Telegram notification fixture now uses real disposable PostgreSQL state and loopback Bot API HTTP: verified and provisional digests, repeated checks across separate processes, eligible ingestion episodes, independent stale-watchdog ownership and recovery only after active delivery. No ingestion or maintenance behavior or schema changes.

The existing Telegram watchdog policies are ported to the same monitor episode table. The disposable fixture verifies sustained CPU pressure, warning-only versus critical disk pressure, persistence over restart, missing readings, recovery deduplication and the process-local PostgreSQL outage state machine. Real PostgreSQL outage/reconnect and full daemon integration remain separate acceptance steps within this Telegram branch.

The isolated native Telegram daemon executes concurrent polling and periodic maintenance against the disposable reporting role and a loopback Bot API. The lifecycle test forces a real PostgreSQL session loss after a successful send and before the durable marker; it checks reconnect/reacquire, no duplicate send, permanent failures, authorization, checkpoint persistence and restart. Production CLI/configuration and container cutover are intentionally unchanged. Full database outage and resource comparison are still required.

The integrated Telegram resource comparison uses 3 fresh processes per runtime, 24 identical loopback long polls, 11 command responses, one maintenance cycle and actual finalized data and durable state under the reporting role. The reporting clock is fixed close to actual wall time so both the command and maintenance loop share the real hourly sample gate. A pre-delivered digest marker prevents time-of-day dependent extra sends; both runtimes must leave it unchanged. GNU time measures CPU and peak RSS; /proc samples warmed RSS/PSS and the existing PostgreSQL wire meter counts transfer/connections. Resource measurements and database size are real, so their text is not compared byte-for-byte; other responses, command markers and checkpoint must agree. These results are local CI measurements, not yet Raspberry Pi production measurements.

Native Telegram production CLI uses the explicit production profile, direct certificate-verified Neon TLS and only the atodotren_telegram role. Configuration and health checks are offline; the manual test requires the literal --confirm-send. The production binary never accepts audit fixture commands. Existing deployment still uses the old Telegram service until packaging and cutover are accepted. No worker/maintenance connection policy or database schema changes.

The existing Compose smoke now starts the native telegram-ops image and invokes its explicit CLI for the one-shot notification. The audit CLI requires the disposable loopback reporting database and fixture token; the production build cannot select this Telegram audit mode. The production overlay pins the same native image for Telegram, with a service-specific override available for independent deployment. The other services are unchanged.

After the verified integrated comparison, the old transport microbenchmark and runtime-vs-runtime daemon executions are no longer required CI work. The native transport keeps its independent wire and failure contracts. The exact former TypeScript and Rust measurements are frozen in tests/fixtures/native-telegram-baseline.json with the source commit/run. The same daemon workload now runs only Rust, retains the functional checks and enforces two connections, 52,000 total PostgreSQL wire bytes and 32 MiB peak/warm RSS and warm PSS; CPU and wall time remain diagnostic. These ceilings allow runner variance while retaining the main gains. Do not retain retired TypeScript purely for performance baselines.

Telegram-specific command, callback and presentation checks now use independent expected syntax, HTML fragments, chart presence, database callback identity and expiration rather than importing the retired bot. The existing administrative ReportingService comparison stays because that implementation remains a supported administrative interface until its separate migration.

The existing six-minute and reporting/digest transfer scenarios now execute the same native Telegram report, monitor and notification paths on the same local database and fake transport, with acknowledgement after each measured operation. The old workload and byte/call/row ceilings are retained for the first native measurement; do not silently loosen them. Only host pressure inputs are fixed in the audit to avoid unrelated CI variance; actual database size reads, SQL and delivery markers remain real. The production binary excludes the transfer fixture.

Telegram applies the same bounded statement_timeout at PostgreSQL session startup rather than issuing an extra SQL SET after connecting. The state contract verifies SHOW statement_timeout = 5s against the actual reporting role; the general worker/maintenance session setup and all transfer ceilings are unchanged. Production Telegram still uses verified TLS and its restricted direct endpoint; confirm connection behavior on the Pi during deployment acceptance.
