import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { performance } from 'node:perf_hooks';
import { arch, cpus } from 'node:os';
import { prepareDatabase, workerPool, importFixture, buildTransferFixture, prepareFeeds,
  localAuditUrl, shiftDate, writeAuditReport, cycles, tripCount, stopsPerTrip } from '../tests/helpers/resource-audit-workload.mjs';

const run = promisify(execFile);
const specs = [
  { name: 'night-empty', scenario: 'night-empty', trains: 0, offset: 0 },
  { name: 'night-alerts', scenario: 'night-alerts', trains: 0, offset: 0 },
  { name: 'running-12-stable', scenario: 'running', trains: 12, offset: -2 },
  { name: 'running-12-rotating', scenario: 'running', trains: 12, rotate: true, offset: -1 },
  { name: 'running-60-rotating', scenario: 'running', trains: 60, rotate: true, offset: 0 },
  { name: 'running-120-rotating', scenario: 'running', trains: 120, rotate: true, offset: 1 },
];
const binary = resolve('crates/worker-native/target/release/atodotren-native');
const cadenceMs = 1000;

async function nativeScenario(spec, date, directory, pool) {
  const workload = prepareFeeds({ ...spec, date });
  const counts = { trip_updates: 0, vehicle_positions: 0, service_alerts: 0 };
  const server = createServer((req, res) => {
    const kind = req.url.slice(1);
    if (!Object.hasOwn(counts, kind)) { res.writeHead(404).end(); return; }
    const feed = workload.feeds[counts[kind]++]?.[kind];
    if (!feed) { res.writeHead(409).end(); return; }
    res.writeHead(200, { 'Content-Type': 'application/x-protobuf' }).end(feed);
  });
  const timeFile = join(directory, spec.name + '.time');
  const before = Number((await pool.query('SELECT count(*) FROM ingest.poll_run')).rows[0].count);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const url = 'http://127.0.0.1:' + server.address().port;
    // Explicit local-only environment: never forward production secrets.
    const env = {
      PATH: process.env.PATH, TZ: 'UTC',
      ATODOTREN_NATIVE_EXPERIMENT: 'true', ATODOTREN_AUDIT_CYCLES: String(cycles),
      DATABASE_URL: localAuditUrl('TEST_WORKER_DATABASE_URL'), DATABASE_SSL_MODE: 'disable',
      GTFS_RT_TRIP_UPDATES_URL: url + '/trip_updates',
      GTFS_RT_VEHICLE_POSITIONS_URL: url + '/vehicle_positions',
      GTFS_RT_SERVICE_ALERTS_URL: url + '/service_alerts',
      GTFS_RT_CYCLE_INTERVAL_MS: String(cadenceMs), GTFS_RT_ALERT_INTERVAL_MS: '1',
      SQLITE_SPOOL_PATH: join(directory, spec.name + '.sqlite'),
      SQLITE_SPOOL_MAX_BYTES: '67108864',
    };
    const { stdout, stderr } = await run('/usr/bin/time',
      ['-f', '%U %S %M %e', '-o', timeFile, binary, 'ingest'],
      { env, timeout: 180000, maxBuffer: 16 * 1024 * 1024 });
    const output = JSON.parse(stdout);
    const report = output.report;
    assert.equal(report.cyclesAttempted, cycles);
    assert.equal(report.successfulCycles, cycles);
    assert.equal(report.postgresPersistedFeeds, cycles * 3);
    assert.equal(report.spooledFeeds, 0);
    assert.equal(output.spoolPending, 0);
    assert.equal(output.spoolDropped, 0);
    assert.equal(report.unmatched, 0);
    assert.equal(report.invalid, 0);
    assert.equal(report.matchedMadrid, spec.scenario === 'running' ? cycles * 2 * spec.trains : spec.scenario === 'night-alerts' ? cycles : 0);
    assert.equal(report.responseBytes, workload.feeds.reduce((sum, feed) => sum + Object.values(feed).reduce((n, body) => n + body.length, 0), 0));
    if (spec.scenario === 'running') assert.ok(report.evidenceInserted > 0);
    assert.deepEqual(counts, { trip_updates: cycles, vehicle_positions: cycles, service_alerts: cycles });
    const after = Number((await pool.query('SELECT count(*) FROM ingest.poll_run')).rows[0].count);
    assert.equal(after - before, cycles * 3, 'durable polls');
    const events = stderr.split('\n').flatMap(line => {
      try { const event = JSON.parse(line); return event.event === 'ingest.cycle' ? [event] : []; }
      catch { return []; }
    });
    assert.equal(events.length, cycles);
    const [user, system, rssKiB, wallSeconds] = (await readFile(timeFile, 'utf8')).trim().split(/\s+/).map(Number);
    assert.ok([user, system, rssKiB, wallSeconds].every(Number.isFinite) && rssKiB > 0);
    return { name: spec.name, runtime: 'rust', date, trains: spec.trains, rotate: spec.rotate ?? false,
      cpuMs: (user + system) * 1000, wallMs: wallSeconds * 1000, processMaxRssBytes: rssKiB * 1024,
      report, samples: events };
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

async function measureStaticImport(directory, pool) {
  const path = await buildTransferFixture(directory);
  const started = performance.now(), cpu = process.cpuUsage();
  const result = await importFixture(pool, directory, '', path);
  const usage = process.cpuUsage(cpu);
  return { name: 'static-import', runtime: 'typescript', cpuMs: (usage.user + usage.system) / 1000,
    wallMs: performance.now() - started, result: { trips: result.trips, stopTimes: result.stopTimes } };
}

const admin = await prepareDatabase();
const pool = workerPool();
const directory = await mkdtemp(join(tmpdir(), 'atodotren-native-resource-'));
const scenarios = [];
let complete = false;
try {
  const date = (await admin.query('SELECT current_date::text AS date')).rows[0].date;
  scenarios.push(await measureStaticImport(directory, pool));
  for (const spec of specs) {
    const result = await nativeScenario(spec, shiftDate(date, spec.offset), directory, pool);
    scenarios.push(result);
    console.log('NATIVE_RESOURCE_SCENARIO ' + JSON.stringify({ ...result, samples: undefined }));
  }
  complete = true;
} finally {
  try {
    const report = { workloadVersion: 2, commit: process.env.GITHUB_SHA ?? null, complete,
      historicalReference: 'tests/fixtures/worker-resource-baseline.json',
      environment: { arch: arch(), cpu: cpus()[0]?.model, logicalCpus: cpus().length },
      fixture: { cycles, trips: tripCount, stopsPerTrip, cadenceMs, alertsEveryCycle: true },
      scenarios };
    await writeAuditReport('worker-resource', report, [
      '# Native isolated worker resource audit', '',
      'The Rust child process is measured with GNU time, excluding the Node fixture server and PostgreSQL. Static import remains TypeScript. Version 2 uses real loopback HTTP and all three feeds every cycle; do not compare raw resource values to the historical TS workload as an equivalent benchmark.', '',
      '| Scenario | Runtime | CPU ms | Wall ms | Peak RSS MiB |',
      '|---|---|---:|---:|---:|',
      ...scenarios.map(s => '| ' + [s.name, s.runtime, s.cpuMs.toFixed(1), s.wallMs.toFixed(1), s.processMaxRssBytes ? (s.processMaxRssBytes / 1048576).toFixed(1) : 'n/a'].join(' | ') + ' |'),
      '', 'Complete: ' + complete, 'Functional gates are mandatory; numeric resources are diagnostic.'
    ].join('\n'));
  } finally {
    await pool.end(); await admin.end(); await rm(directory, { recursive: true, force: true });
  }
}
