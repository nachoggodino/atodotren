#!/usr/bin/env python3
"""Read-only, bounded daily Parquet export from retained canonical detail."""

import argparse
from datetime import date
import errno
import hashlib
import ipaddress
import json
import os
from pathlib import Path
import re
import sys
import tempfile

import psycopg
import pyarrow as pa
import pyarrow.parquet as pq

FORMAT = "anden-infinito/renfe-canonical-v1"
DEFAULT_ALGORITHM = "aggregate-v1"
BATCH_SIZE = 2048
HEX_SHA256 = re.compile(r"[0-9a-f]{64}")
# Keep a stable explicit field set and use native PostgreSQL types to avoid
# bigint precision loss, preserve NULL, and retain UTC instants to microseconds.
TYPES = {
    20: pa.int64(), 21: pa.int16(), 23: pa.int32(), 25: pa.string(),
    700: pa.float32(), 1082: pa.date32(), 1184: pa.timestamp("us", tz="UTC"),
}

DATASETS = {
    "journeys.parquet": """
        SELECT j.service_date, j.id AS journey_id, n.slug AS network_slug,
               l.public_code AS line_code, b.slug AS branch_slug, j.direction,
               p.public_id AS service_pattern_public_id, f.sha256 AS static_sha256,
               j.source_trip_id, j.start_time, j.start_date_source,
               j.scheduled_start_seconds, j.scheduled_end_seconds,
               j.scheduled_start_at, j.scheduled_end_at, j.trip_relationship,
               j.lifecycle_status, j.opportunity_source, j.matching_method, j.matching_version,
               j.matching_confidence, j.canonical_algorithm_version,
               j.first_evidence_at, j.last_evidence_at, j.finalized_at,
               j.revision, j.repair_version, j.repaired_at, j.repair_reason,
               j.evidence_version
        FROM core.journey j
        JOIN core.network n ON n.id = j.network_id
        JOIN core.line l ON l.id = j.line_id
        JOIN core.branch b ON b.id = j.branch_id
        JOIN core.service_pattern p ON p.id = j.service_pattern_id
        JOIN gtfs_static.feed_version f ON f.id = j.feed_version_id
        WHERE j.service_date = %s
        ORDER BY j.id
    """,
    "stops.parquet": """
        SELECT s.service_date, s.journey_id, s.stop_sequence,
               st.public_id AS station_public_id, s.source_stop_id,
               s.scheduled_arrival_seconds, s.scheduled_arrival_at,
               s.renfe_arrival_at, s.renfe_arrival_delay_seconds,
               s.derived_delay_seconds, s.delay_discrepancy_seconds,
               s.first_stopped_presence_at, s.selected_delay_seconds,
               s.selected_delay_source, s.evidence_status, s.evidence_first_captured_at,
               s.evidence_selected_captured_at, s.evidence_selected_source_at,
               s.evidence_selected_idempotency_key, s.stop_relationship,
               s.matching_method, s.matching_version, s.canonical_algorithm_version,
               s.finalized_at, s.revision, s.repair_version, s.repaired_at
        FROM core.journey_stop s
        JOIN core.station st ON st.id = s.station_id
        WHERE s.service_date = %s
        ORDER BY s.journey_id, s.stop_sequence
    """,
}


def snapshot(conn):
    # Both files and finalization metadata must describe the very same snapshot.
    conn.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
    conn.execute("SET LOCAL TIME ZONE 'UTC'")
    conn.execute("SET LOCAL statement_timeout = '2min'")
    conn.execute("SET LOCAL lock_timeout = '2s'")
    conn.execute("SET LOCAL idle_in_transaction_session_timeout = '2min'")


def retained_days(conn, first, last):
    # Inventory from the partition catalog so no large table scan is required.
    return [day for day, in conn.execute("""
        SELECT to_date(right(child.relname, 8), 'YYYYMMDD') AS day
        FROM pg_catalog.pg_inherits i
        JOIN pg_catalog.pg_class child ON child.oid = i.inhrelid
        WHERE i.inhparent = 'core.journey'::regclass AND NOT i.inhdetachpending
          AND child.relname ~ '^journey_[0-9]{8}$'
          AND child.relname BETWEEN 'journey_' || to_char(%s::date,'YYYYMMDD')
                                AND 'journey_' || to_char(%s::date,'YYYYMMDD')
        ORDER BY child.relname
    """, (first, last))]


def write_parquet(conn, path, sql, day):
    with conn.cursor(name="canonical_export") as rows:
        rows.execute(sql, (day,))
        first = rows.fetchmany(BATCH_SIZE)
        fields = [pa.field(column.name, TYPES[column.type_code]) for column in rows.description]
        schema = pa.schema(fields)
        count = 0
        with pq.ParquetWriter(path, schema, compression="zstd", write_page_checksum=True) as writer:
            batch = first
            while batch:
                columns = list(zip(*batch, strict=True))
                table = pa.Table.from_arrays(
                    [pa.array(values, type=field.type) for values, field in zip(columns, fields, strict=True)],
                    schema=schema,
                )
                writer.write_table(table)
                count += len(batch)
                batch = rows.fetchmany(BATCH_SIZE)
        return count


def digest(path):
    with path.open("rb") as file:
        result = hashlib.file_digest(file, "sha256").hexdigest()
        return {"sha256": result, "bytes": os.fstat(file.fileno()).st_size}


def canonical_json(value):
    return json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode() + b"\n"


def fsync(path):
    with path.open("rb") as file:
        os.fsync(file.fileno())


def fsync_directory(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def verify(directory, expected_identity=None):
    if directory.is_symlink() or not directory.is_dir():
        raise ValueError("Bundle is not a regular directory")
    manifest_path = directory / "manifest.json"
    if manifest_path.is_symlink() or not manifest_path.is_file() or manifest_path.stat().st_size > 64 * 1024:
        raise ValueError("Invalid bundle manifest")
    raw_manifest = manifest_path.read_bytes()
    manifest = json.loads(raw_manifest)
    identity = hashlib.sha256(raw_manifest).hexdigest()
    if directory.name != identity or (expected_identity is not None and identity != expected_identity):
        raise ValueError("Manifest hash does not match bundle identity")
    if manifest.get("format") != FORMAT or set(manifest.get("files", {})) != set(DATASETS):
        raise ValueError("Unexpected archive format or dataset names")
    if {entry.name for entry in directory.iterdir()} != {*DATASETS, "manifest.json"}:
        raise ValueError("Unexpected bundle contents")
    for name, metadata in manifest["files"].items():
        path = directory / name
        if path.is_symlink() or not path.is_file():
            raise ValueError(f"{name}: not a regular file")
        if digest(path) != {k: metadata[k] for k in ("sha256", "bytes")}:
            raise ValueError(f"{name}: invalid checksum or size")
        if pq.read_metadata(path).num_rows != metadata["rows"]:
            raise ValueError(f"{name}: invalid row count")
    return manifest


def finalization_state(conn, day, algorithm):
    return conn.execute("""
        SELECT f.status, f.source_journey_count, f.source_stop_count, f.source_checksum,
               f.aggregate_checksum, f.schedule_contribution_checksum, f.finalized_at,
               EXISTS (SELECT 1 FROM analytics.dirty_scope WHERE service_date = %s)
        FROM (SELECT 1) dummy
        LEFT JOIN operations.service_day_finalization f
          ON f.service_date = %s AND f.aggregate_algorithm_version = %s
    """, (day, day, algorithm)).fetchone()


def describe_snapshot(state, counts):
    status, journeys, stops, checksum, aggregate_checksum, schedule_checksum, finalized_at, dirty = state
    return {
        "status": "verified-counts" if status == "verified" and not dirty and counts == (journeys, stops)
        else "provisional",
        "database_status": status,
        "dirty_scope_at_snapshot": dirty,
        "finalized_at_utc": finalized_at.isoformat() if finalized_at is not None else None,
        "database_recorded_journeys": journeys,
        "database_recorded_stops": stops,
        "database_recorded_source_sha256": checksum,
        "database_recorded_aggregate_sha256": aggregate_checksum,
        "database_recorded_schedule_sha256": schedule_checksum,
    }


def export_day(conn, output, day, algorithm, allow_provisional=False):
    if not output.is_dir() or output.is_symlink():
        raise ValueError("Create the private output directory on its mounted disk before exporting")
    date_dir = output / day.isoformat()
    date_dir.mkdir(mode=0o700, exist_ok=True)
    if date_dir.is_symlink():
        raise ValueError("Archive date directory must not be a symlink")
    # Temporary and final directories share a filesystem. An incomplete
    # export never appears under a completed, content-addressed directory.
    with tempfile.TemporaryDirectory(dir=date_dir, prefix=".export-") as work:
        staging = Path(work)
        with conn.transaction():
            snapshot(conn)
            if day not in retained_days(conn, day, day):
                raise ValueError("No retained canonical journey partition for this date")
            if not conn.execute("""
                SELECT EXISTS (
                    SELECT 1 FROM pg_catalog.pg_inherits
                    WHERE inhparent = 'core.journey_stop'::regclass AND NOT inhdetachpending
                      AND inhrelid = to_regclass('core.journey_stop_' || to_char(%s::date,'YYYYMMDD'))
                )
            """, (day,)).fetchone()[0]:
                raise ValueError("No matching retained canonical stop partition for this date")
            state = finalization_state(conn, day, algorithm)
            if not allow_provisional and (state[0] != "verified" or state[-1]):
                raise ValueError("Day not verified or still dirty; use --allow-provisional for a recovery snapshot")
            files = {}
            for name, sql in DATASETS.items():
                path = staging / name
                files[name] = {"rows": write_parquet(conn, path, sql, day)}
        for name in DATASETS:
            path = staging / name
            fsync(path)
            files[name].update(digest(path))
        counts = tuple(files[name]["rows"] for name in DATASETS)
        if sum(counts) == 0:
            raise ValueError("No retained canonical rows; not creating a zero-row bundle")
        finalization = describe_snapshot(state, counts)
        if not allow_provisional and finalization["status"] != "verified-counts":
            raise ValueError("Exported row counts do not match verification; no bundle published")
        manifest = {
            "format": FORMAT, "source": "Renfe Operadora (Andén Infinito processing)",
            "service_date": day.isoformat(), "service_timezone": "Europe/Madrid",
            "aggregate_algorithm_version": algorithm, "finalization": finalization,
            "files": files,
        }
        manifest_bytes = canonical_json(manifest)
        manifest_path = staging / "manifest.json"
        manifest_path.write_bytes(manifest_bytes)
        fsync(manifest_path)
        fsync_directory(staging)
        identity = hashlib.sha256(manifest_bytes).hexdigest()
        final = date_dir / identity
        try:
            if not final.exists():
                staging.rename(final)
        except OSError as error:
            if error.errno not in (errno.EEXIST, errno.ENOTEMPTY):
                raise  # Another exporter may have published the same immutable bundle.
        verify(final, identity)
        fsync_directory(date_dir)
        fsync_directory(output)
        return final


def is_disposable_loopback(params):
    # Require explicit loopback for the test-only TLS exemption. Do not trust
    # a localhost host name when hostaddr silently redirects it elsewhere.
    def local(value):
        if value == "localhost":
            return True
        try:
            return ipaddress.ip_address(value).is_loopback
        except ValueError:
            return False

    hosts = params.get("host", "").split(",")
    addresses = params.get("hostaddr", "").split(",")
    if not all(map(local, hosts)):
        return False
    if params.get("hostaddr"):
        return all(map(local, addresses))
    return not os.environ.get("PGHOSTADDR")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    inventory = sub.add_parser("inventory", help="List retained partition dates in a bounded interval")
    inventory.add_argument("--from", type=date.fromisoformat, required=True, dest="first")
    inventory.add_argument("--to", type=date.fromisoformat, required=True, dest="last")
    export = sub.add_parser("export", help="Export one retained service date into a private directory")
    export.add_argument("--date", type=date.fromisoformat, required=True)
    export.add_argument("--output", type=Path, required=True)
    export.add_argument("--algorithm", default=DEFAULT_ALGORITHM)
    export.add_argument("--allow-provisional", action="store_true")
    check = sub.add_parser("verify", help="Verify manifest identity, SHA-256, bytes and Parquet row counts")
    check.add_argument("bundle", type=Path)
    args = parser.parse_args()
    if args.command == "verify":
        print(json.dumps(verify(args.bundle), ensure_ascii=False))
        return
    if args.command == "inventory" and not 0 <= (args.last - args.first).days <= 30:
        parser.error("Choose an ordered range of at most 31 dates")
    dsn = os.environ.get("ARCHIVE_BACKUP_DATABASE_URL", "")
    if not dsn:
        parser.error("Set ARCHIVE_BACKUP_DATABASE_URL to the read-only backup connection")
    params = psycopg.conninfo.conninfo_to_dict(dsn)
    if not is_disposable_loopback(params) and params.get("sslmode") != "verify-full":
        parser.error("Remote archive backup connections must explicitly use sslmode=verify-full")
    with psycopg.connect(dsn, connect_timeout=10, application_name="atodotren-canonical-archive") as conn:
        if args.command == "inventory":
            snapshot(conn)
            print(json.dumps([day.isoformat() for day in retained_days(conn, args.first, args.last)]))
        else:
            print(export_day(conn, args.output, args.date, args.algorithm, args.allow_provisional))


if __name__ == "__main__":
    try:
        main()
    except psycopg.Error as error:
        # Keep the error useful without including DSN, role or endpoint details.
        sys.exit(f"PostgreSQL archive query failed ({error.__class__.__name__}, SQLSTATE {error.sqlstate})")
    except (ValueError, KeyError) as error:
        sys.exit(f"Canonical archive: {error}")
