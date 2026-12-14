# Andén Infinito: private Renfe archive

The archive starts when capture is enabled; earlier raw responses cannot be recovered from Neon. Existing PostgreSQL retention may still remove normalized observations before a later export. A backfill can only cover rows actually present and must record what was available, not reconstruct missing history.

## Scope and clocks

- Capture the unfiltered responses from the **existing** Renfe Cercanías endpoints, with timestamps, provenance and SHA-256. Do not fetch a second copy, add other Renfe services, or archive demo/test data to the real bucket.
- The archive considers the full contents of those feeds, unlike the Madrid metrics on the web. It does not claim complete nationwide coverage. Keep the matching version of the static GTFS ZIP; version by content, not filename or date.
- Hourly raw batches use **UTC capture time**, independently of the Madrid service date used by canonical trips and stops. Retries or late commits must not overwrite previously confirmed objects.
- Source: [Renfe Operadora Open Data](https://data.renfe.com/es/), [trip updates](https://data.renfe.com/es/dataset/horarios-viaje-cercanias), [vehicle positions](https://data.renfe.com/es/dataset/ubicacion-vehiculos), and the [terms of reuse](https://data.renfe.com/legal). Capture does not authorize public release. Review all source licences and record attribution, source dates, and changes before publishing any datasets.

## Rollout, off by default

Do not activate the archive by updating the worker image alone. Review the optional Compose overlay and size a separate persistent spool on the Pi's SSD first. Keep Neon, migrations, the web deployment, and the existing SQLite ingestion spool independent. Pass credentials to the uploader only; use a bucket-scoped R2 key, no public endpoint or public bucket access, no secrets in Git or logs. Bucket locks are a separate operation: validate writes, retries, and recovery with a temporary private bucket or prefix before enabling a long lock. Refer to [R2 conditional writes](https://developers.cloudflare.com/r2/api/s3/conditional-operations/) and [bucket locks](https://developers.cloudflare.com/r2/buckets/bucket-locks/).

At saturation the pilot prioritizes the live service: **never evict an unverified capture**. Refuse new archival writes once the archive quota or free-space reserve is reached and surface an explicit archival incident. The live ingestion path can continue, so the incident creates a gap in archival coverage. Make that gap visible; do not describe the archive as complete. Use a separate disk or enforce an independent filesystem quota so spool and one in-progress bundle cannot consume the live worker's disk reserve. Alerts running on the Pi cannot report a total loss of Pi power or internet; retain an external heartbeat for that case.

## Release gates

| Stage | What must be proved |
| --- | --- |
| Acquisition | Exactly one source request per scheduled poll; original RT bytes and static ZIP survive process restart without changing the existing parser or writer; failed polls leave a record. |
| Shipping | Streaming compression and upload bound the working set. Retry a lost response and recover after restarting with an outstanding upload. A conflict is accepted only if the remote bytes match. Do not release the local batch until verified. |
| Canonical export | Start with daily trips/stops and a read-only backfill. Record format/schema, row counts, source time range, projection version, sizes and checksums. Revision identity is separate from capture time. Export evidence before retention only once the archive can verify the exact partitions using the same lifecycle boundaries as the database. Keep destructive retention changes out of initial rollout. |
| Restore | Download a private object, verify its digest and members, decode in an isolated environment, and compare expected counts. Run on ARM64 and measure CPU, max RSS, spool growth, compression and upload volume on the actual Pi before choosing limits. |

Keep releases separate from raw data. A future release can reference a versioned manifest and dataset files without requiring a new database or API. No additional read services, bucket provisioning, billing changes, public publication, **live** backfill, or retention changes are implied by this branch.

For the implemented manual daily export and backfill, see the [canonical archive runbook](CANONICAL_ARCHIVE.md). Do not use archive receipts to control retention until the pre-drop proof is implemented and tested.

## Cost pilot

7 GB/month is a scenario, not a measured ingest rate. Measure both before and after compression and track operations separately; three source files per hour is only a starting estimate (spill parts, retry and verification increase requests). See [R2 pricing](https://developers.cloudflare.com/r2/pricing/) and [the December 2026 pricing announcement](https://developers.cloudflare.com/changelog/post/2026-12-08-r2-pricing-update/). Compare the measured monthly forecast against quota. Take a second copy on an independent disk once a restore from the primary archive has been proved.

## Optional Compose overlay

Use the same Compose files and environment file as the currently deployed stack, followed by the archive overlay. The examples below show the repository's base Compose configuration. On a Pi using a managed database, keep the existing managed-database overlay and service selection; do not bring up a new local database just to archive. Provision a real absolute path owned by the worker UID (1000), set `ARCHIVE_HOST_SPOOL_DIR` to it, and verify that it is mounted from the expected filesystem before starting. The overlay refuses to create a missing host path, and the archive spool must **not** point to the existing SQLite spool directory.

```sh
docker compose --env-file .env -f compose.yaml -f compose.archive.yaml config --quiet
```

Including the overlay enables local capture for the worker and any new static import. Only the optional `archive-upload` profile starts the uploader; run exactly one uploader on the spool, and do not invoke a separate `--once` while it is running; a scoped R2 endpoint, bucket and key must be supplied privately. Capture-only is suitable for a short isolated test, not indefinite operation. To stop creating new captures without discarding the backlog, recreate the producers without the overlay. Keep their normal runtime configuration, and leave the archive filesystem intact while the uploader drains it. Never use `down --volumes` or remove the spool to resolve a backlog.

Set `TELEGRAM_ARCHIVE_MONITOR_PATH=/archive` only if the archive uploader is expected to run. The existing private bot then reads archive status and reports missing heartbeat, overdue backlog, integrity/upload errors, or rejected captures. The archive monitor does not issue Renfe requests and receives no R2 credentials. A recovery clears the current alert, not the historical coverage gap.

Allow at least 70 MiB for one uploader bundle in addition to the logical capture budget, the configured free-space floor, SQLite overhead, and normal host/storage headroom. The defaults are initial limits, not a basis for a retention guarantee.

## Verify a downloaded object

Download a private object to a disposable directory using your scoped R2 client. Save the SHA-256 recorded at publication (S3 metadata `x-amz-meta-sha256` records it; keep an independent copy where feasible). With Python 3.11+ and `zstd` installed, run:

```sh
python3 scripts/archive/verify-raw.py path/to/object.tar.zst --sha256 <expected-sha256>
```

The verifier does not extract paths from the tar. It validates the compressed object and each bundled payload, and lists any static ZIP references to download and verify separately. Successful verification covers that object, not coverage of every scheduled poll. Keep producer logs and count failed/missing attempts explicitly when calculating coverage.

## Capture failures and recovery

Realtime ingestion hands attempts to a separate local process. Its queue holds at most eight attempts and 64 MiB of payloads, including the write in progress. This is a payload limit, not a process memory limit. Budget for IPC copies and the producer's own Node runtime during the Pi pilot. A response above 64 MiB can still be ingested with a higher live response limit, but archival rejects it and reports a gap. External static ZIPs have a separate 256 MiB limit. Static import runs separately and waits for the ZIP copy before deleting its temporary download.

Only a published spool record is durable. A crash can lose queued attempts. Shutdown waits up to half the worker shutdown budget (capped at five seconds) to drain. A stalled producer is stopped after one minute. Failed opens are retried on subsequent polls. Queue overflow is logged immediately and the rejection marker is coalesced while writes are blocked. Reconcile incident logs with poll counts when assessing coverage.

With archive monitoring enabled, Telegram checks the realtime producer independently of the uploader. The producer records the observation time of each enabled feed's last committed attempt in `producer.json`, including archived HTTP and network failures. Missing status or inactivity beyond the larger of five minutes and three configured intervals opens a producer incident with a two-minute notification grace period. Expect this incident if deliberately draining after stopping producers.

After two minutes, recovery checks interrupted staging records. It promotes complete records, releases empty reservations and moves ambiguous fragments into `quarantine/<record-id>/`. The uploader also isolates malformed records and invalid local payloads there before making a new selection. A remote mismatch keeps the original claim for investigation. Quarantined files still occupy disk outside the active queue quota, so keep the independent filesystem limit and free-space reserve.

For a quarantine incident, inspect the producer and uploader logs, record the affected feeds and times, and copy the entire quarantined directory to a private recovery disk. Verify the copy and investigate the cause before moving the originals out of quarantine. Do not edit the SQLite reservations, fabricate metadata, or discard unverified bytes. The alert remains active while quarantine contains entries. Clearing it does not restore missing coverage.
