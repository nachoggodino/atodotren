"""Integration entry point: use only a freshly migrated disposable PostgreSQL."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

import psycopg
import pyarrow.parquet as pq

SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "archive" / "canonical.py"
DATABASE = "atodotren_archive_test"
SCHEMA_FIXTURE = """
INSERT INTO core.line (network_id, slug, public_code, name_es, name_en)
SELECT id, 'archive-line', 'CA', 'Archive', 'Archive' FROM core.network WHERE slug = 'madrid';
INSERT INTO core.branch (line_id, slug, name_es, name_en)
SELECT id, 'archive-branch', 'Archive', 'Archive' FROM core.line WHERE slug = 'archive-line';
INSERT INTO core.station (network_id, public_id, slug_es, slug_en, name_es, name_en)
SELECT id, 'archive-station', 'archive-station', 'archive-station', 'Archive', 'Archive'
FROM core.network WHERE slug = 'madrid';
INSERT INTO core.service_pattern (branch_id, public_id, direction, pattern_hash, name_es, name_en)
SELECT id, 'archive-pattern', 0, repeat('a',64), 'Archive', 'Archive'
FROM core.branch WHERE slug = 'archive-branch';
INSERT INTO gtfs_static.feed_version (network_id, source_url, sha256, archive_bytes)
SELECT id, 'fixture:archive.zip', repeat('b',64), 100 FROM core.network WHERE slug = 'madrid';
INSERT INTO gtfs_static.stop (feed_version_id, stop_id, stop_name)
SELECT id, 'archive-stop', 'Archive' FROM gtfs_static.feed_version WHERE source_url = 'fixture:archive.zip';
INSERT INTO gtfs_static.route (feed_version_id, route_id, route_short_name, route_type)
SELECT id, 'archive-route', 'CA', 2 FROM gtfs_static.feed_version WHERE source_url = 'fixture:archive.zip';
INSERT INTO gtfs_static.calendar_service (feed_version_id, service_id, monday)
SELECT id, 'archive-service', true FROM gtfs_static.feed_version WHERE source_url = 'fixture:archive.zip';
INSERT INTO gtfs_static.trip (feed_version_id, trip_id, route_id, service_id)
SELECT id, 'archive-trip', 'archive-route', 'archive-service'
FROM gtfs_static.feed_version WHERE source_url = 'fixture:archive.zip';
INSERT INTO gtfs_static.stop_time (feed_version_id, trip_id, stop_sequence, stop_id, arrival_seconds)
SELECT id, 'archive-trip', 1, 'archive-stop', 900 FROM gtfs_static.feed_version
WHERE source_url = 'fixture:archive.zip';
"""
DAY_FIXTURE = """
INSERT INTO core.journey (
    service_date, id, network_id, feed_version_id, source_trip_id, start_date_source,
    line_id, branch_id, direction, service_pattern_id, scheduled_start_seconds,
    scheduled_end_seconds, scheduled_start_at, scheduled_end_at, trip_relationship,
    lifecycle_status, matching_method, matching_version, matching_confidence,
    canonical_algorithm_version, first_evidence_at, last_evidence_at, finalized_at
) OVERRIDING SYSTEM VALUE
SELECT day, 9007199254740993, n.id, f.id, 'archive-trip', 'provided', l.id, b.id, 0,
       p.id, 800, 900, day::timestamp AT TIME ZONE 'UTC',
       day::timestamp + interval '15 min', 'SCHEDULED', 'closed', 'active-exact-trip',
       'fixture', 1, 'fixture', day::timestamp, day::timestamp, day::timestamp
FROM core.network n
JOIN core.line l ON l.network_id = n.id AND l.slug = 'archive-line'
JOIN core.branch b ON b.line_id = l.id AND b.slug = 'archive-branch'
JOIN core.service_pattern p ON p.branch_id = b.id AND p.public_id = 'archive-pattern'
JOIN gtfs_static.feed_version f ON f.network_id = n.id AND f.source_url = 'fixture:archive.zip'
CROSS JOIN (VALUES (current_date-2), (current_date-1)) days(day);
INSERT INTO core.journey_stop (
    service_date, journey_id, stop_sequence, station_id, feed_version_id, source_trip_id,
    source_stop_id, scheduled_arrival_seconds, scheduled_arrival_at,
    selected_delay_seconds, selected_delay_source, renfe_arrival_delay_seconds,
    evidence_status, matching_method, matching_version, canonical_algorithm_version, finalized_at
)
SELECT j.service_date, j.id, 1, s.id, j.feed_version_id, j.source_trip_id, 'archive-stop',
       900, j.scheduled_end_at, -123, 'provided_delay', -123, 'reported_only',
       j.matching_method, j.matching_version, j.canonical_algorithm_version, j.finalized_at
FROM core.journey j JOIN core.station s ON s.network_id = j.network_id
WHERE j.source_trip_id = 'archive-trip' AND s.public_id = 'archive-station';
INSERT INTO operations.verification_result (scope_kind, service_date, aggregate_algorithm_version, passed)
VALUES ('service_day', current_date-2, 'aggregate-v1', true);
INSERT INTO operations.service_day_finalization (
    service_date, aggregate_algorithm_version, status, verification_id, finalized_at,
    source_journey_count, source_stop_count, source_segment_count,
    source_checksum, aggregate_checksum, schedule_contribution_checksum
)
SELECT service_date, aggregate_algorithm_version, 'verified', id, clock_timestamp(),
       1, 1, 0, repeat('c',64), repeat('d',64), repeat('e',64)
FROM operations.verification_result WHERE service_date = current_date-2;
-- The fixture stands in for finalization and the aggregate worker draining its queue.
DELETE FROM analytics.dirty_scope WHERE service_date = current_date-2;
"""


def local_dsn(name):
    value = os.environ[name]
    fields = psycopg.conninfo.conninfo_to_dict(value)
    if fields.get("host") not in {"127.0.0.1", "localhost", "::1"} or fields.get("dbname") != DATABASE:
        raise ValueError(f"{name} must point to a dedicated loopback {DATABASE} database")
    return value


class CanonicalArchive(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.backup_dsn = local_dsn("ARCHIVE_BACKUP_DATABASE_URL")
        with psycopg.connect(local_dsn("TEST_ARCHIVE_ADMIN_DATABASE_URL")) as conn:
            conn.execute("SET LOCAL TIME ZONE 'UTC'")
            conn.execute(SCHEMA_FIXTURE)
            conn.execute(DAY_FIXTURE)
            cls.verified, cls.provisional, cls.empty = conn.execute(
                "SELECT current_date-2, current_date-1, current_date"
            ).fetchone()

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)

    def cli(self, *args, check=True):
        result = subprocess.run(
            [sys.executable, SCRIPT, *map(str, args)], check=False, text=True, capture_output=True,
            env={**os.environ, "ARCHIVE_BACKUP_DATABASE_URL": self.backup_dsn},
        )
        if check:
            self.assertEqual(result.returncode, 0, result.stderr)
        return result

    def export(self, day, *args, check=True):
        return self.cli("export", "--date", day.isoformat(), "--output", self.temp.name, *args, check=check)

    def test_roundtrip_retries_and_detects_corruption(self):
        bundle = Path(self.export(self.verified).stdout.strip())
        self.assertEqual(self.export(self.verified).stdout.strip(), str(bundle))
        manifest = json.loads(self.cli("verify", bundle).stdout)
        self.assertEqual(manifest["finalization"]["status"], "verified-counts")
        self.assertEqual(manifest["files"]["stops.parquet"]["rows"], 1)
        journey, = pq.read_table(bundle / "journeys.parquet").to_pylist()
        stop, = pq.read_table(bundle / "stops.parquet").to_pylist()
        self.assertEqual(journey["journey_id"], 9007199254740993)
        self.assertEqual(journey["journey_id"], stop["journey_id"])
        self.assertEqual(journey["static_sha256"], "b" * 64)
        self.assertEqual(str(stop["scheduled_arrival_at"].tzinfo), "UTC")
        self.assertIsNone(stop["renfe_arrival_at"])
        self.assertEqual(stop["selected_delay_seconds"], -123)
        subprocess.run(["node", str(Path(__file__).with_name("publish-canonical.mjs")), str(bundle)],
                       check=True, env={**os.environ, "ARCHIVE_PYTHON": sys.executable})
        with (bundle / "stops.parquet").open("ab") as file:
            file.write(b"altered on disk")
        self.assertIn("invalid checksum or size", self.cli("verify", bundle, check=False).stderr)

    def test_inventory_and_deliberate_provisional_export(self):
        inventory = json.loads(self.cli(
            "inventory", "--from", self.verified.isoformat(), "--to", self.empty.isoformat(),
        ).stdout)
        self.assertEqual(inventory, [day.isoformat() for day in (self.verified, self.provisional, self.empty)])
        self.assertIn("not verified", self.export(self.provisional, check=False).stderr)
        bundle = Path(self.export(self.provisional, "--allow-provisional").stdout.strip())
        self.assertEqual(json.loads(self.cli("verify", bundle).stdout)["finalization"]["status"], "provisional")
        self.assertIn("No retained canonical rows", self.export(self.empty, "--allow-provisional", check=False).stderr)


if __name__ == "__main__":
    unittest.main()
