#!/usr/bin/env python3
"""Verify a downloaded private Renfe raw archive without extracting it."""

import argparse
import hashlib
import json
from pathlib import Path
import re
import subprocess
import tarfile

SHA256 = re.compile(r"[0-9a-f]{64}")
EVENT = re.compile(r"\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z-[\da-f-]{36}")
SOURCES = {"trip-updates", "vehicle-positions", "service-alerts", "gtfs-static"}
MAX_RECORDS = 256
MAX_PAYLOAD = 64 * 1024**2
MAX_STATIC = 256 * 1024**2
MAX_METADATA = 2 * 1024**2


def descriptor(entry, limit):
    size, sha = entry.get("payloadBytes"), entry.get("sha256")
    if type(size) is not int or size < 0 or size > limit or not isinstance(sha, str) or not SHA256.fullmatch(sha):
        raise ValueError("Invalid payload descriptor")
    return size, sha


def verify(stream):
    attempts, payloads, static_objects = set(), {}, {}
    total_bytes = 0
    with tarfile.open(fileobj=stream, mode="r|", encoding="ascii", bufsize=tarfile.BLOCKSIZE) as archive:
        manifest = archive.next()
        if manifest is None or manifest.name != "metadata.jsonl" or not manifest.isfile() or not 0 < manifest.size <= MAX_METADATA:
            raise ValueError("Invalid archive metadata member")
        for line in archive.extractfile(manifest):
            entry = json.loads(line)
            if not isinstance(entry, dict) or entry.get("schemaVersion") != 1 or entry.get("source") not in SOURCES:
                raise ValueError("Unknown metadata schema or source")
            event_id = entry.get("id")
            if not isinstance(event_id, str) or not EVENT.fullmatch(event_id) or event_id in attempts or len(attempts) >= MAX_RECORDS:
                raise ValueError("Invalid, duplicate or excessive attempt ID")
            attempts.add(event_id)
            object_key = entry.get("object")
            if object_key is None:
                if entry.get("payloadBytes") != 0 or entry.get("sha256") is not None:
                    raise ValueError("Unreferenced payload")
                continue
            external = (entry["source"] == "gtfs-static" and entry.get("outcome") == "success"
                        and object_key == f"static/renfe/{entry.get('sha256')}.zip")
            size, sha = descriptor(entry, MAX_STATIC if external else MAX_PAYLOAD)
            if external:
                static_objects[object_key] = sha
            elif object_key == event_id + ".bin":
                payloads[object_key] = (size, sha)
            else:
                raise ValueError("Unexpected object or member path")
        while (member := archive.next()) is not None:
            expected = payloads.pop(member.name, None)
            if expected is None or not member.isfile() or member.size != expected[0]:
                raise ValueError("Unexpected, duplicate or truncated member")
            total_bytes += member.size
            if total_bytes > MAX_PAYLOAD:
                raise ValueError("Archive exceeds the supported payload bound")
            if hashlib.file_digest(archive.extractfile(member), "sha256").hexdigest() != expected[1]:
                raise ValueError("Member checksum mismatch")
    if not attempts or payloads:
        raise ValueError("Archive records or members are missing")
    return {"attempts": len(attempts), "payloadBytes": total_bytes, "staticObjectsToVerifySeparately": static_objects}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("--sha256", required=True, help="Expected SHA-256 from the independent object record")
    args = parser.parse_args()
    if not SHA256.fullmatch(args.sha256):
        parser.error("--sha256 must be 64 lowercase hex characters")
    try:
        # Keep the same open file during verification (no path replacement between reads).
        with args.archive.open("rb") as source:
            if hashlib.file_digest(source, "sha256").hexdigest() != args.sha256:
                raise ValueError("Archive checksum mismatch")
            source.seek(0)
            with subprocess.Popen(["zstd", "--decompress", "--stdout", "--memory=32MB"], stdin=source, stdout=subprocess.PIPE) as decoded:
                try:
                    result = verify(decoded.stdout)
                    # Allow the decoder to finish, but reject excessive data beyond a valid USTAR end.
                    trailer = decoded.stdout.read(10241)
                    if len(trailer) > 10240 or any(trailer):
                        raise ValueError("Unexpected data after tar end")
                    if decoded.wait() != 0:
                        raise ValueError("Zstandard stream is invalid")
                finally:
                    if decoded.poll() is None:
                        decoded.kill()
        print(json.dumps(result, sort_keys=True))
    except (OSError, ValueError, tarfile.TarError) as error:
        parser.exit(1, f"Verification failed: {error}\n")


if __name__ == "__main__":
    main()
