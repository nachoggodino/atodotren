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

## Cost pilot

7 GB/month is a scenario, not a measured ingest rate. Measure both before and after compression and track operations separately; three source files per hour is only a starting estimate (spill parts, retry and verification increase requests). See [R2 pricing](https://developers.cloudflare.com/r2/pricing/) and [the December 2026 pricing announcement](https://developers.cloudflare.com/changelog/post/2026-12-08-r2-pricing-update/). Compare the measured monthly forecast against quota. Take a second copy on an independent disk once a restore from the primary archive has been proved.
