import assert from 'node:assert/strict';
import test from 'node:test';
import { archiveObservations } from '@atodotren/worker/archive-monitor';

const now = Date.parse('2026-12-11T03:00:00Z');
const minute = 60_000;
const recent = { schemaVersion: 1, heartbeatAtMs: now - minute, queuedBytes: 150_000, lastConfirmedAtMs: now - minute };

void test('Archive monitor allows a normal open hour and reports a stalled backlog', () => {
  const pending = (minutes: number) => archiveObservations({ ...recent, oldestPendingAtMs: now - minutes * minute }, null, now).find((row) => row.key === 'archive.backlog');
  assert.equal(pending(61)?.active, false);
  assert.equal(pending(121)?.active, true);
  assert.match(pending(121)?.detail ?? '', /150000.*121 min/);
});

void test('Archive monitor treats unavailable status as unknown, not recovery of a transfer incident', () => {
  const rows = new Map(archiveObservations({ ...recent, heartbeatAtMs: now - 13 * minute }, null, now).map((row) => [row.key, row.active]));
  assert.equal(rows.get('archive.unavailable'), true);
  assert.equal(rows.get('archive.transfer'), null);
});

void test('A checksum mismatch and a rejected capture are immediately actionable', () => {
  const rows = new Map(archiveObservations({ ...recent, lastError: 'integrity', failureSinceAtMs: now }, { atMs: now }, now).map((row) => [row.key, row.active]));
  assert.equal(rows.get('archive.transfer'), true);
  assert.equal(rows.get('archive.capture_rejected'), true);
});
