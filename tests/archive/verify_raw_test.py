"""Offline restore contracts with actual tar and Zstandard streams."""
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import unittest


VERIFY = Path(__file__).resolve().parents[2] / "scripts/archive/verify-raw.py"
SHA = "a" * 64
KEY = f"static/renfe/{SHA}.zip"
MIB = 1024**2


class RawRestore(unittest.TestCase):
    def verify(self, size, trailer=b""):
        body = json.dumps({
            "schemaVersion": 1, "source": "gtfs-static", "outcome": "success",
            "id": "2026-12-10T09-00-00.000Z-" + "a" * 36,
            "payloadBytes": size, "sha256": SHA, "object": KEY,
        }).encode() + b"\n"
        member = tarfile.TarInfo("metadata.jsonl")
        member.size = len(body)
        tar = member.tobuf() + body + bytes(-len(body) % 512 + 1024) + trailer
        data = subprocess.run(["zstd", "-c"], input=tar, capture_output=True, check=True).stdout
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "bundle.tar.zst"
            path.write_bytes(data)
            return subprocess.run(
                [sys.executable, VERIFY, path, "--sha256", hashlib.sha256(data).hexdigest()],
                capture_output=True, text=True, check=False,
            )

    def test_external_zip_has_its_own_bound(self):
        result = self.verify(256 * MIB)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout)["staticObjectsToVerifySeparately"], {KEY: SHA})
        self.assertIn("Invalid payload descriptor", self.verify(256 * MIB + 1).stderr)

    def test_trailing_data_is_not_lost_to_tar_read_ahead(self):
        self.assertIn("Unexpected data after tar end", self.verify(1, b"unexpected").stderr)


if __name__ == "__main__":
    unittest.main()
