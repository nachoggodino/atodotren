import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

import { inspectSpool } from '@atodotren/worker/spool-inspection';

void test('administrative spool inspection does not create, expire or rewrite native queue rows', () => {
  const directory = mkdtempSync(join(tmpdir(), 'atodotren-spool-inspection-'));
  const path = join(directory, 'spool.sqlite');
  try {
    assert.deepEqual(inspectSpool(path, 2_000_000), {
      path, writable: false, sizeBytes: 0, maxBytes: 2_000_000, pendingCount: 0, droppedCount: 0,
    });
    assert.equal(existsSync(path), false);
    const db = new DatabaseSync(path);
    try {
      db.exec(`CREATE TABLE pending_operation (captured_at_ms INTEGER);
        CREATE TABLE dropped_operation (dropped_count INTEGER);
        INSERT INTO pending_operation VALUES (0), (1);
        INSERT INTO dropped_operation VALUES (4), (7);`);
    } finally { db.close(); }
    const before = readFileSync(path);
    const result = inspectSpool(path, 2_000_000);
    assert.deepEqual(result, { path, writable: true, sizeBytes: before.length, maxBytes: 2_000_000,
      pendingCount: 2, droppedCount: 11 });
    assert.deepEqual(readFileSync(path), before);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
