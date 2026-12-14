import { URL } from 'node:url';
import assert from 'node:assert/strict';
import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Client, Pool } from 'pg';
import { migrateToLatest } from '@atodotren/db';
import { importStaticFeed, renfeMadridMapping } from '@atodotren/gtfs-static';
import { OutageSpool, runIngest, protobufTypes } from '@atodotren/gtfs-realtime';
import { buildTransferFixture, cycles, cycleMs, endpoints, feedFor, tripCount, stopsPerTrip } from './database-transfer-workload.mjs';

export const workloadVersion = 1;
export { buildTransferFixture, cycles, cycleMs, tripCount, stopsPerTrip };

export function localAuditUrl(name) {
  const url = new URL(process.env[name] ?? '');
  assert.ok(['127.0.0.1', 'localhost'].includes(url.hostname), 'Audit requires a local database');
  assert.equal(url.pathname, '/atodotren_audit', 'Refusing a non-disposable database');
  return url.toString();
}

export function auditDatabaseUrl(name, database) {
  assert.ok(['atodotren_audit', 'atodotren_audit_retention', 'atodotren_audit_upgrade'].includes(database));
  const url = new URL(localAuditUrl(name));
  url.pathname = '/' + database;
  return url.toString();
}

export function workerPool(database = 'atodotren_audit') {
  return new Pool({ connectionString: auditDatabaseUrl('TEST_WORKER_DATABASE_URL', database), ssl: false, max: 5, statement_timeout: 60_000 });
}

export async function migrateAuditDatabase(database, migrationsDirectory = resolve('migrations')) {
  return migrateToLatest({
    connection: { url: auditDatabaseUrl('TEST_MIGRATOR_DATABASE_URL', database), sslMode: 'disable', poolMax: 2,
      connectionTimeoutMs: 5_000, idleTimeoutMs: 5_000, statementTimeoutMs: 120_000, applicationName: 'local-resource-audit-migrate' },
    migrationsDirectory,
  });
}

export async function prepareDatabase(database = 'atodotren_audit', migrationsDirectory = resolve('migrations')) {
  const admin = new Client({ connectionString: auditDatabaseUrl('TEST_ADMIN_DATABASE_URL', database), ssl: false, statement_timeout: 120_000 });
  await admin.connect();
  try {
    await admin.query('REVOKE ALL ON SCHEMA public FROM PUBLIC');
    await admin.query('GRANT CREATE ON DATABASE ' + database + ' TO atodotren_migration_admin');
    await migrateAuditDatabase(database,migrationsDirectory);
    return admin;
  } catch (error) { await admin.end(); throw error; }
}

// The production partition windows stay unchanged; inject only the wall
// clock into the two creation guards in a disposable audit database.
export async function installFixtureClock(admin) {
  for (const name of ['ingest.ensure_realtime_partitions(date)', 'core.ensure_journey_partitions(date)']) {
    const { rows } = await admin.query('SELECT pg_get_functiondef($1::regprocedure) AS definition', [name]);
    const definition = rows[0].definition;
    assert.equal((definition.match(/\bcurrent_date\b/gi) ?? []).length, 2, 'Unexpected partition clock contract: ' + name);
    await admin.query(definition.replace(/\bcurrent_date\b/gi,
      "COALESCE(NULLIF(current_setting('atodotren.audit_today', true), '')::date, CURRENT_DATE)"));
  }
}

export function shiftDate(date, days) {
  return new Date(Date.parse(date + 'T12:00:00Z') + days * 86_400_000).toISOString().slice(0, 10);
}

export async function importFixture(pool, directory, variant = '', fixturePath) {
  const path = fixturePath ?? await buildTransferFixture(directory, variant);
  const result = await importStaticFeed({
    pool, source: { kind: 'file', path }, temporaryDirectory: directory,
    mapping: { ...renfeMadridMapping,
      canaries: { requiredLineCodes: ['C-1'], requiredStationPublicIds: ['atocha', 'aeropuerto-t4'],
        minimumStations: 3, minimumTrips: tripCount, requireReferencedShapes: true } },
  });
  assert.equal(result.result, 'imported', JSON.stringify(result));
  assert.equal(result.retained.trips, tripCount);
  assert.equal(result.retained.stopTimes, tripCount * stopsPerTrip);
  return { trips: result.retained.trips, stopTimes: result.retained.stopTimes, report: result };
}

// New, independently versioned workload: stable or rotating exact IDs,
// changing delays, and identical trip/vehicle identities within a cycle.
function runningFeed(kind, clock, date, trains, cycle, rotate) {
  const timestamp = Math.floor(clock / 1000);
  const entity = [];
  if (kind !== 'service_alerts') {
    for (let index = 0; index < trains; index += 1) {
      const n = 320 + index + (rotate ? cycle * 8 : 0);
      assert.ok(n < tripCount);
      const trip = { tripId: '10TRIP-METER-' + String(n).padStart(4, '0'),
        routeId: '10T0001C1', startDate: date.replaceAll('-', '') };
      if (kind === 'trip_updates') {
        entity.push({ id: 'trip-' + n, tripUpdate: { trip, timestamp,
          stopTimeUpdate: [1, 2, 3].map((stopSequence) => ({ stopSequence,
            arrival: { delay: 30 + index % 20 + cycle % 4 } })) } });
      } else {
        entity.push({ id: 'vehicle-' + n, vehicle: { trip, timestamp,
          vehicle: { id: 'meter-' + n }, currentStopSequence: 2, stopId: '10STOP-B',
          currentStatus: 1, position: { latitude: 40.4466, longitude: -3.6924 } } });
      }
    }
  }
  return protobufTypes.FeedMessage.encode({ header: { gtfsRealtimeVersion: '2.0', timestamp }, entity }).finish();
}

export function prepareFeeds({ date, scenario, trains = 12, rotate = false, count = cycles, startHourUtc = 10 }) {
  const start = Date.parse(date + (scenario === 'night-empty' ? 'T02:00:00Z' : scenario === 'night-alerts' ? 'T03:00:00Z' : 'T' + String(startHourUtc).padStart(2, '0') + ':00:00Z'));
  const feeds = Array.from({ length: count }, (_, cycle) => Object.fromEntries(endpoints.map(({ kind }) => [
    kind, scenario === 'running' ? runningFeed(kind, start + cycle * cycleMs, date, trains, cycle, rotate)
      : feedFor(scenario, kind, start + cycle * cycleMs, date),
  ])));
  return { start, feeds, count, scenario, trains };
}

export async function runAuditIngest({ pool, directory, label, workload, onCycle = () => {}, onPoll = () => {} }) {
  const { start, feeds, count, scenario, trains } = workload;
  const spool = new OutageSpool(join(directory, label + '.sqlite'), 64 * 1024 * 1024);
  let cycle = 0;
  let polls = 0;
  try {
    const report = await runIngest({
      pool, spool, cycles: count,
      config: { endpoints, requestTimeoutMs: 10_000, maxResponseBytes: 32 * 1024 * 1024,
        cycleIntervalMs: cycleMs, alertIntervalMs: 60_000, failureThreshold: 3,
        matchingRateMinimum: 0.02, matchingRateRecoveryMinimum: 0.05, matchingRecoveryThreshold: 3,
        malformedRateMaximum: 0.25, spoolWarningRatio: 0.75, staleAfterMs: 120_000 },
      now: () => new Date(start + cycle * cycleMs),
      sleep: async () => { onCycle(cycle); cycle += 1; },
      fetchImplementation: async (url) => new globalThis.Response(feeds[cycle][new URL(String(url)).pathname.slice(1)], { status: 200 }),
      onEvent: (event, fields) => {
        if (event === 'ingest.poll') {
          polls += 1;
          assert.equal(fields.resultClass, 'success', label);
          assert.equal(fields.postgres, true, label);
          onPoll(fields);
        }
      },
    });
    onCycle(cycle);
    assert.equal(report.successfulCycles, count, label);
    assert.equal(report.postgresPersistedFeeds, count * 2 + Math.ceil(count / 2));
    assert.equal(polls, report.postgresPersistedFeeds);
    assert.equal(report.spooledFeeds, 0);
    assert.equal(spool.stats().pendingCount, 0);
    assert.equal(report.invalid, 0);
    assert.equal(report.unmatched, 0);
    assert.equal(report.matchedMadrid, scenario === 'running' ? count * 2 * trains : scenario === 'night-alerts' ? Math.ceil(count / 2) : 0);
    if (scenario === 'running') assert.ok(report.evidenceInserted > 0);
    return report;
  } finally { spool.close(); }
}

export async function writeAuditReport(name, report, markdown) {
  const output = resolve(name + '-report');
  await mkdir(output, { recursive: true });
  await writeFile(join(output, name + '.json'), JSON.stringify(report, null, 2) + '\n');
  await writeFile(join(output, name + '.md'), markdown + '\n');
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, markdown + '\n');
}
