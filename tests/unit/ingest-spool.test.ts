import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  mergeStaticMatchIndex,
  StaticMatchCache,
  matchTrip,
  OutageSpool,
  type NormalizedBatch,
  type StaticMatchIndex,
} from '@atodotren/gtfs-realtime';

import { activeTrip, previousTrip, realtimePoll } from '../helpers/realtime.js';

void test('long-running static cache replaces candidates when active/previous identities change', () => {
  const initial: StaticMatchIndex = {
    versionIdentity: { activeFeedVersionId: '10', previousFeedVersionId: '9' },
    candidates: [activeTrip, previousTrip],
  };
  const activated: StaticMatchIndex = {
    versionIdentity: { activeFeedVersionId: '11', previousFeedVersionId: '10' },
    candidates: [{ ...activeTrip, feedVersionId: '11' }, { ...activeTrip, versionPosition: 'previous' }],
  };
  const merged = mergeStaticMatchIndex(initial, activated);
  assert.deepEqual(merged.versionIdentity, activated.versionIdentity);
  assert.deepEqual(merged.candidates.map((candidate) => candidate.feedVersionId), ['11', '10']);
  assert.equal(merged.candidates.some((candidate) => candidate.feedVersionId === '9'), false);
});

void test('static cache shares positive and negative lookups, reprojects calendars, and invalidates on version change', async () => {
  let reads = 0;
  let loads = 0;
  let active = '10';
  let fail = false;
  let loadFail = false;
  const descriptor = { tripId: '10T1', routeId: '10R1', startTime: '25:15:00', scheduleRelationship: 'SCHEDULED' };
  const unknown = { tripId: 'unknown', scheduleRelationship: 'SCHEDULED' };
  const calendar = {
    startDate: '2026-08-01', endDate: '2026-08-31',
    weekdays: [false, true, true, true, true, true, false],
    exceptions: { '2026-08-18': 2, '2026-08-22': 1 },
  };
  const cache = new StaticMatchCache({} as never, async () => {
    reads += 1;
    if (fail) throw new Error('offline');
    return { activeFeedVersionId: active };
  }, async (_pool, descriptors, routes, stops, _dates, version) => {
    loads += 1;
    if (loadFail) throw new Error('lookup offline');
    assert.equal(version?.activeFeedVersionId, active);
    return {
      versionIdentity: version,
      candidates: descriptors.some((item) => item.tripId === '10T1' || item.routeId === '10R1')
        ? [{ ...activeTrip, feedVersionId: active, serviceCalendar: calendar }] : [],
      alertRoutes: new Map((routes ?? []).map((route) => [route, { feedVersionId: active, lineId: '1' }])),
      alertStops: new Map((stops ?? []).map((stop) => [stop, { feedVersionId: active, stationId: '100' }])),
    };
  });
  const first = await cache.load([descriptor, unknown], ['10R1'], ['A'], ['2026-08-17'], 0);
  assert.equal(first.candidates[0]?.serviceDates?.has('2026-08-17'), true);
  assert.equal(matchTrip(first, { ...descriptor, startDate: '20260817' }).disposition, 'active-exact-trip');
  const next = await cache.load([descriptor, unknown], ['10R1'], ['A'], ['2026-08-18', '2026-08-22'], 30_000);
  assert.deepEqual([...next.candidates[0]!.serviceDates!], ['2026-08-22']);
  assert.equal(next.alertRoutes?.get('10R1')?.lineId, '1');
  assert.equal(reads, 1);
  assert.equal(loads, 1);
  const fresh = { tripId: 'new', scheduleRelationship: 'SCHEDULED' };
  loadFail = true;
  const partial = await cache.load([descriptor, fresh], [], [], ['2026-08-22'], 60_000);
  assert.equal(cache.usedFallback, true);
  assert.equal(matchTrip(partial, { ...descriptor, startDate: '20260822' }).disposition, 'active-exact-trip');
  loadFail = false;
  await cache.load([fresh], [], [], ['2026-08-22'], 90_000);
  assert.equal(cache.usedFallback, false);
  assert.equal(loads, 3);
  fail = true;
  const offline = await cache.load([descriptor, { ...fresh, tripId: 'other' }], [], [], ['2026-08-22'], 300_000);
  assert.equal(cache.usedFallback, true);
  assert.equal(matchTrip(offline, { ...descriptor, startDate: '20260822' }).disposition, 'active-exact-trip');
  fail = false;
  active = '11';
  loadFail = true;
  await assert.rejects(cache.load([descriptor], [], [], ['2026-08-22'], 300_000), /lookup offline/);
  loadFail = false;
  const updated = await cache.load([descriptor, unknown], ['10R1'], ['A'], ['2026-08-22'], 300_000);
  assert.equal(updated.versionIdentity?.activeFeedVersionId, '11');
  assert.equal(updated.candidates[0]?.feedVersionId, '11');
  assert.equal(loads, 5);
  assert.equal(cache.usedFallback, false);
});

void test('partial cache refuses incomplete exact and fallback lookups until all candidates are known', async () => {
  const descriptor = { tripId: '10T1', startDate: '20260817', scheduleRelationship: 'SCHEDULED' };
  const fallback = { routeId: '10R1', startTime: '25:15:00', startDate: '20260817', scheduleRelationship: 'SCHEDULED' };
  const unknown = { ...fallback, tripId: '10T2' };
  const second = { ...activeTrip, tripId: '10T2' };
  let fail = false;
  const cache = new StaticMatchCache({} as never, async () => ({ activeFeedVersionId: '10' }),
    async (_pool, descriptors, _routes, _stops, _dates, version) => {
      if (fail) throw new Error('lookup offline');
      return {
        versionIdentity: version,
        candidates: descriptors.some((item) => item.routeId === '10R1') ? [activeTrip, second]
          : descriptors.some((item) => item.tripId === '10T1') ? [activeTrip]
          : descriptors.some((item) => item.tripId === '10T2') ? [second] : [],
      };
    });
  await cache.load([descriptor], [], [], [], 0);
  fail = true;
  const partial = await cache.load([descriptor, fallback, unknown], [], [], [], 30_000);
  assert.equal(cache.usedFallback, true);
  assert.equal(matchTrip(partial, descriptor).disposition, 'active-exact-trip');
  assert.equal(matchTrip(partial, fallback).disposition, 'unmatched');
  assert.equal(matchTrip(partial, unknown).disposition, 'unmatched');
  fail = false;
  const complete = await cache.load([descriptor, fallback], [], [], [], 60_000);
  assert.equal(matchTrip(complete, fallback).disposition, 'ambiguous');
  fail = true;
  const missingExact = await cache.load([unknown, fallback], [], [], [], 90_000);
  assert.equal(matchTrip(missingExact, unknown).disposition, 'unmatched');
  assert.equal(matchTrip(missingExact, fallback).disposition, 'ambiguous');
  fail = false;
  const recovered = await cache.load([unknown], [], [], [], 120_000);
  assert.equal(cache.usedFallback, false);
  assert.equal(matchTrip(recovered, unknown).candidate?.tripId, '10T2');
});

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
