# Private canonical Parquet export

Raw Renfe feeds are independent of this export. The canonical exporter
reads data still attached in PostgreSQL. It does not import from Renfe,
change the database, modify retention, or publish a dataset. It uses
a separate, optional Python environment, not the Node worker image.

## Initial backfill and recurring runs

Run from a separate machine with Python 3.12, an encrypted private output
disk with enough temporary space, and the backup reader connection
(`atodotren_backup_reader`, not the migration or worker login). Keep
`ARCHIVE_BACKUP_DATABASE_URL` in the operator's secret environment, not
in shell history. Remote PostgreSQL requires `sslmode=verify-full`; supply a trusted CA with `sslrootcert=system` or the appropriate CA path.

```sh
python3 -m venv /tmp/atodotren-parquet
/tmp/atodotren-parquet/bin/pip install -r scripts/archive/requirements.txt
python=/tmp/atodotren-parquet/bin/python
"$python" scripts/archive/canonical.py inventory --from 2026-12-01 --to 2026-12-11
bundle=$("$python" scripts/archive/canonical.py export --date 2026-12-01 --output /private/archive/canonical)
"$python" scripts/archive/canonical.py verify "$bundle"
```

Start with the oldest retained dates. Inventory a month at a time; it
lists attached journey partitions, including empty precreated partitions.
Export one day per invocation, sequentially, to limit the load on Neon.
The command exits without publishing on a missing partition, no retained
rows, unverified/dirty dates or unexpected row counts. Explicit
`--allow-provisional` preserves data still available for an unverified,
dirty or inconsistent day, but never marks it verified. An already pruned
day is a gap; it cannot be reconstructed by this tool. Do not query
production just to test this command; use the integration fixture.

Each date contains one directory per manifest SHA-256. Inside are
`journeys.parquet`, `stops.parquet`, and `manifest.json`. Both files come
from one read-only repeatable-read transaction; `journey_id` joins
journeys and stops within the service date. Each row file is streamed
through a server-side cursor in batches of 2,048 and uses Zstandard
Parquet compression. The manifest ties local file hashes, lengths and
row counts to the date and recorded finalization data. `verified-counts`
means the database reported a verified clean day and the exported counts
match; it is not an independent recomputation of the database's canonical
source checksum. Current timetable-only opportunities are distinguishable
from evidence-backed journeys. Revisions and stop evidence provenance are
preserved, and each journey identifies its static feed ZIP by SHA-256.
Same Parquet bytes and same finalization metadata lead to the same immutable
bundle. Run the verifier again after copying a bundle elsewhere.

## Private R2 copy

After locally verifying a bundle, build the Node worker once and run the
manual publisher from a trusted host with the private bucket's scoped
credentials in the environment (the same `ARCHIVE_R2_*` configuration
as the raw archive worker):

```sh
npm run build --workspace @atodotren/worker
ARCHIVE_PYTHON="$python" node scripts/archive/publish-canonical.mjs "$bundle"
```

Objects are grouped under `canonical/YYYY/MM/DD/<manifest-sha256>/`.
Both data objects are written conditionally (never overwrite) and verified
via a streamed remote GET before the manifest is written and verified.
An interrupted upload can leave data objects without a manifest; retry
the same bundle rather than deleting objects. A private provisional bundle
can be archived and remains explicitly labelled provisional in its manifest.

## Boundary with retention

A local bundle is **never** permission to delete PostgreSQL data or
remove anything from the raw spool. Existing pilot retention affects
capture partitions and does not delete canonical journeys and stops.
Existing detailed retention uses a separate partition signature,
day verification and month seal. A later integration should:

1. Keep any archive receipt tied to the exact source signature, algorithm
   version, archive format and remote manifest SHA-256. Use credentials
   separate from the exporter to write/validate receipts. Verify the
   receipt at drop time under the same retention concurrency controls,
   not merely by date or by existence of a filename.
2. Keep retention unchanged until tested on disposable PostgreSQL and
   demonstrated to block on missing, stale or corrupt remote copies and
   to permit only an exact verified snapshot. For normalized evidence a
   UTC capture partition can span several Madrid service dates; its
   own partition signature and export are required. A daily canonical
   export cannot substitute for that evidence copy.

This phase does not write receipts, trigger retention or run an unattended
production backfill.

Run the dedicated integration contract from the repository root after
`npm ci`, with Docker and the Python dependencies above:
`ARCHIVE_PYTHON="$python" bash scripts/archive/canonical-contract.sh`.
It uses an isolated PostgreSQL 18 instance, a real backup-reader login and
a simulated object store; no Renfe, Neon or R2 account is accessed.
