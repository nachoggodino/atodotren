import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  OutageSpool,
  type NormalizedBatch,
} from '@atodotren/gtfs-realtime';

import { realtimePoll } from '../helpers/realtime.js';

void test('SQLite spool is restart-safe, duplicate-safe, bounded, and sheds vehicle state first', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'atodotren-spool-'));
  const path = join(directory, 'spool.sqlite');
  try {
    const spool = new OutageSpool(path, 2_000_000);
    const batch: NormalizedBatch = {
      feedKind: 'vehicle_positions', capturedAt: '2099-08-17T10:00:01.000Z',
      headerTimestamp: 1_725_000_000, matchedMadridCount: 1, nonMadridCount: 0,
      unmatchedCount: 0, invalidCount: 0, filteredEntities: [],
      operations: [{
        kind: 'vehicle_state', idempotencyKey: 'a'.repeat(64), stateKey: 'state',
        capturedAt: '2099-08-17T10:00:01.000Z', feedVersionId: '10', sourceTripId: '10T1',
        lineId: '1', branchId: '2', servicePatternId: '3', entityId: 'x'.repeat(1_350_000),
        currentStatus: 'IN_TRANSIT_TO', feedHeaderTimestamp: 1_725_000_000,
        projectionInput: 'none', contentChecksum: 'b'.repeat(64),
      }],
    };
    const stored = spool.enqueue({ poll: realtimePoll('1'), batch });
    assert.equal(stored.stored, true);
    assert.equal(stored.droppedVehiclePositions, 0);
    assert.equal(spool.enqueue({ poll: realtimePoll('1'), batch }).duplicate, true);
    const important: NormalizedBatch = {
      ...batch,
      feedKind: 'service_alerts',
      operations: [{
        kind: 'service_alert', idempotencyKey: 'c'.repeat(64), sourceAlertId: 'alert',
        feedHeaderTimestamp: 1_725_000_000, capturedAt: '2099-08-17T10:00:02.000Z',
        activePeriods: [], cause: 'UNKNOWN_CAUSE', effect: 'UNKNOWN_EFFECT',
        headerText: 'important'.repeat(80_000), descriptionText: '',
        contentChecksum: 'd'.repeat(64),
        targets: [{ order: 0, feedVersionId: '10', routeId: '10R1' }],
      }],
    };
    const priorityStored = spool.enqueue({ poll: realtimePoll('2'), batch: important });
    assert.equal(priorityStored.stored, true);
    assert.equal(priorityStored.droppedVehiclePositions, 1);
    assert.ok(spool.sizeBytes() <= spool.capacityBytes);
    spool.close();
    const reopened = new OutageSpool(path, 2_000_000);
    assert.equal(reopened.stats().pendingCount, 1);
    assert.equal(reopened.stats().droppedByReason.capacity_vehicle_shed, 1);
    reopened.close();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
