import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { URL } from 'node:url';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createInterface } from 'node:readline';
import { nativeAudit, nativeAuditBinary } from '../tests/helpers/native-history-fixture.mjs';
import { Client, Pool } from 'pg';
import { migrateToLatest } from '@atodotren/db';
import { importStaticFeed, renfeMadridMapping } from '@atodotren/gtfs-static';
import { loadStaticMatchIndex, matchTrip } from '@atodotren/gtfs-realtime';
import { auditAdditionalServices, serviceScenarios } from '../tests/helpers/database-transfer-services.mjs';
import { auditCanonicalization } from '../tests/helpers/canonical-transfer-study.mjs';
import { createPostgresMeter, difference } from '../tests/helpers/postgres-meter.mjs';
import {
  buildTransferFixture, cycles, cycleMs, endpoints, feedFor,
  runningTrains, stopsPerTrip, tripCount, workloadVersion,
} from '../tests/helpers/database-transfer-workload.mjs';

function localUrl(name) {
  const url = new URL(process.env[name] ?? '');
  assert.ok(['127.0.0.1', 'localhost'].includes(url.hostname), name + ' must point to a disposable local database');
  assert.equal(url.pathname, '/atodotren_transfer', 'Refusing to benchmark a non-disposable database');
  return url.toString();
}

const output = resolve(process.env.TRANSFER_REPORT_DIR ?? 'transfer-report');
const adminUrl = localUrl('TEST_ADMIN_DATABASE_URL');
const workerUrl = localUrl('TEST_WORKER_DATABASE_URL');
const migratorUrl = localUrl('TEST_MIGRATOR_DATABASE_URL');
const telegramUrl = localUrl('TEST_TELEGRAM_DATABASE_URL');
const webUrl = localUrl('TEST_WEB_DATABASE_URL');
const directory = await mkdtemp(join(tmpdir(), 'atodotren-transfer-'));
const admin = new Client({ connectionString: adminUrl, ssl: false });
const scenarios = [];
let canonicalizationStudy = null;
const baseline = JSON.parse(await readFile(new URL('../tests/fixtures/database-transfer-baseline.json', import.meta.url), 'utf8'));
assert.equal(baseline.workloadVersion, workloadVersion, 'Update the reference explicitly when changing workload version');
const serviceBaseline = JSON.parse(await readFile(new URL('../tests/fixtures/database-transfer-services-baseline.json', import.meta.url), 'utf8'));
assert.equal(serviceBaseline.workloadVersion, workloadVersion, 'Update additional service reference explicitly when changing workload version');
const violations = [];
const unexpectedWebFailures = [];
const expectedScenarios = [...Object.keys(baseline.scenarios), ...serviceScenarios];
const nativeScenarios = new Set([...Object.keys(baseline.scenarios), 'finalization']);
const run = promisify(execFile);

// The real native HTTP loop exercises exactly 24 logical cycles at the old
// fixture cadence. An audit-only clock/ack handshake avoids CI wall-time
// sleeps without attributing the next cycle's bytes to the previous one.
async function nativeIngest(name, date, hour, meteredUrl, sample) {
  const start = Date.parse(date + 'T' + hour + ':00:00Z');
  const counts = Object.fromEntries(endpoints.map(e => [e.kind, 0]));
  let responseBytes = 0;
  const server = createServer((req, res) => {
    const kind = req.url.slice(1);
    if (!Object.hasOwn(counts, kind)) { res.writeHead(404).end(); return; }
    const cycle = counts[kind]++ * (kind === 'service_alerts' ? 2 : 1);
    if (cycle >= cycles) { res.writeHead(409).end(); return; }
    const body = feedFor(name, kind, start + cycle * cycleMs, date);
    responseBytes += body.length;
    res.writeHead(200, { 'Content-Type': 'application/x-protobuf' }).end(body);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const root = 'http://127.0.0.1:' + server.address().port;
    const fixture = join(directory, name + '.json');
    await writeFile(fixture, JSON.stringify({
      fixtureClockStart: new Date(start).toISOString(),
      cycles, cycleIntervalMs: cycleMs, alertIntervalMs: 60000,
      requestTimeoutMs: 10000, maxResponseBytes: 32 * 1024 * 1024,
      endpoints: endpoints.map(({kind}) => ({kind, url: root + '/' + kind}))
    }));
    const pending = run(nativeAuditBinary, ['poll-loop', fixture, '1', join(directory, name + '.sqlite')], {
      env: { PATH: process.env.PATH, TZ: 'UTC', TEST_WORKER_DATABASE_URL: meteredUrl },
      timeout: 240000, maxBuffer: 16 * 1024 * 1024
    });
    let eventCount = 0, eventError;
    const child = pending.child;
    child.stdin.on('error', error => { eventError ??= error; });
    const lines = createInterface({ input: child.stderr });
    lines.on('line', line => {
      if (eventError) return;
      try {
        const event = JSON.parse(line);
        assert.equal(event.event, 'ingest.cycle');
        eventCount += 1;
        assert.equal(event.report.cyclesAttempted, eventCount);
        assert.equal(event.report.successfulCycles, eventCount);
        assert.equal(event.spoolPending, 0);
        sample('cycle-' + eventCount);
        child.stdin.write('sampled\\n');
      } catch (error) {
        eventError = error;
        child.kill('SIGTERM');
        child.stdin.end();
      }
    });
    const {stdout} = await pending;
    if (eventError) throw eventError;
    const output = JSON.parse(stdout).result;
    const report = output.report;
    assert.equal(eventCount, cycles);
    assert.deepEqual(counts, {trip_updates: cycles, vehicle_positions: cycles, service_alerts: cycles / 2});
    assert.equal(report.cyclesAttempted, cycles);
    assert.equal(report.successfulCycles, cycles);
    assert.equal(report.postgresPersistedFeeds, cycles * 2 + cycles / 2);
    assert.equal(report.spooledFeeds, 0);
    assert.equal(output.spoolPending, 0);
    assert.equal(output.spoolDropped, 0);
    assert.equal(report.invalid, 0);
    assert.equal(report.unmatched, 0);
    assert.equal(report.responseBytes, responseBytes);
    assert.equal(report.matchedMadrid, name === 'running' ? cycles * 2 * runningTrains : name === 'night-alerts' ? cycles / 2 : 0);
    if (name === 'running') assert.ok(report.evidenceInserted > 0);
    return {cycles, polls: report.postgresPersistedFeeds, matchedMadrid: report.matchedMadrid,
      evidenceInserted: report.evidenceInserted, evidenceRepeated: report.evidenceRepeated, renfeFixtureBytes: responseBytes};
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
}

async function sqlStats(role) {
  const filter = "userid = (SELECT oid FROM pg_roles WHERE rolname = $1) AND dbid = (SELECT oid FROM pg_database WHERE datname = current_database())";
  const total = await admin.query('SELECT coalesce(sum(calls),0)::text AS calls, coalesce(sum(rows),0)::text AS rows FROM pg_stat_statements WHERE ' + filter, [role]);
  const top = await admin.query('SELECT calls::text, rows::text, left(query, 4000) AS query FROM pg_stat_statements WHERE ' + filter + ' ORDER BY rows DESC, calls DESC, query LIMIT 15', [role]);
  return {
    calls: Number(total.rows[0].calls),
    rowsAffectedOrReturned: Number(total.rows[0].rows),
    topByRows: top.rows.map((row) => ({ calls: Number(row.calls), rows: Number(row.rows), query: row.query })),
  };
}

async function measure(name, operation, databaseUrl = workerUrl) {
  console.log('Measuring ' + name);
  await admin.query('SELECT pg_stat_statements_reset()');
  const meter = await createPostgresMeter(databaseUrl);
  const pool = new Pool({ connectionString: meter.url, ssl: false, max: 5, idleTimeoutMillis: 30_000, statement_timeout: 30_000 });
  const samples = [];
  let previous = meter.snapshot();
  const sample = (label) => {
    const current = meter.snapshot();
    samples.push({ ...difference(current, previous), ...(label === undefined ? {} : { label }) });
    previous = current;
  };
  try {
    const result = await operation(pool, sample, meter.url);
    const total = meter.snapshot(); // exclude termination messages
    const sql = await sqlStats(new URL(databaseUrl).username);
    assert.ok(total.receivedBytes > 0 && total.sentBytes > 0 && sql.calls > 0, name + ': no measured workload');
    assert.ok(total.dataRowBytes <= total.receivedBytes, name + ': invalid frame accounting');
    const measured = {
      receivedBytes: total.receivedBytes, sentBytes: total.sentBytes,
      dataRows: total.dataRows, sqlCalls: sql.calls,
      coldReceivedBytes: samples[0]?.receivedBytes ?? null,
      warmReceivedBytes: samples.length > 1 ? Math.round((total.receivedBytes - samples[0].receivedBytes) / (samples.length - 1)) : null,
    };
    const budget = baseline.scenarios[name] ?? serviceBaseline.scenarios[name];
    assert.ok(budget || serviceScenarios.includes(name), 'Unknown transfer workload ' + name);
    // Native driver protocol and transaction structure differ from Node pg.
    // Keep TS ceilings as historical evidence, not equivalent native budgets.
    const enforced = nativeScenarios.has(name) ? null : budget;
    const exceeded = [];
    for (const [metric, ceiling] of Object.entries(enforced?.ceilings ?? {})) {
      assert.ok(Number.isFinite(measured[metric]) && Number.isFinite(ceiling), 'Invalid budget metric ' + metric);
      if (measured[metric] > ceiling) exceeded.push({ metric, actual: measured[metric], ceiling });
    }
    violations.push(...exceeded.map((violation) => ({ scenario: name, ...violation })));
    const comparison = {
      measured, reference: budget?.reference ?? null, ceilings: enforced?.ceilings ?? null,
      historicalCeilings: nativeScenarios.has(name) ? budget?.ceilings ?? null : null,
      receivedDeltaPercent: budget ? (measured.receivedBytes / budget.reference.receivedBytes - 1) * 100 : null,
      exceeded,
    };
    if (name === 'web') {
      for (const failure of result.failedRequests ?? []) {
        unexpectedWebFailures.push(failure);
      }
    }
    const summary = { name, runtime: nativeScenarios.has(name) ? 'rust' : 'typescript', total, samples, sql, result, comparison };
    scenarios.push(summary);
    console.log('TRANSFER_SCENARIO ' + JSON.stringify({
      name, total, calls: sql.calls, rowsAffectedOrReturned: sql.rowsAffectedOrReturned,
      coldReceivedBytes: samples[0]?.receivedBytes ?? null,
      warmReceivedBytes: samples.length > 1 ? Math.round((total.receivedBytes - samples[0].receivedBytes) / (samples.length - 1)) : null,
    }));
    console.log('TRANSFER_BUDGET ' + JSON.stringify({ name, ...comparison }));
    if (serviceScenarios.includes(name)) {
      for (const sample of samples) console.log('TRANSFER_OPERATION ' + JSON.stringify({ name, ...sample }));
    }
    return summary;
  } finally {
    try { await pool.end(); } finally { await meter.close(); }
  }
}

async function writeReport() {
  await mkdir(output, { recursive: true });
  const report = {
    workloadVersion: 2,
    referenceWorkloadVersion: workloadVersion,
    commit: process.env.GITHUB_SHA ?? null,
    fixture: { trips: tripCount, stopsPerTrip, runningTrains, cycleMs, cycles },
    measurement: 'PostgreSQL plaintext wire bytes; no TCP/IP, TLS, or provider billing overhead. Setup excluded.',
    baselineSourceCommit: baseline.sourceCommit,
    serviceBaselineSourceCommit: serviceBaseline.sourceCommit,
    webDiagnosticReference: serviceBaseline.webDiagnostic,
    unexpectedWebFailures,
    violations,
    complete: scenarios.length === expectedScenarios.length,
    diagnosticBlockers: scenarios.flatMap(({ name, result }) => (result.failedRequests ?? []).map((failure) => ({ scenario: name, ...failure }))),
    scenarios, canonicalizationStudy,
  };
  await writeFile(join(output, 'database-transfer.json'), JSON.stringify(report, null, 2) + '\n');
  const markdown = [
    '## Native and auxiliary database transfer audit',
    '',
    'Synthetic, local PostgreSQL 18 workload; no production services used.',
    '',
    '| Scenario | DB → client bytes | Client → DB bytes | DataRows | SQL calls | First cycle bytes | Mean later cycle bytes | Egress vs reference | Budget |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---|',
    ...scenarios.map(({ name, total, samples, sql, comparison, result }) =>
      '| ' + [name, total.receivedBytes, total.sentBytes, total.dataRows, sql.calls,
        samples[0]?.receivedBytes ?? '—',
        samples.length > 1 ? Math.round((total.receivedBytes - samples[0].receivedBytes) / (samples.length - 1)) : '—',
        comparison.receivedDeltaPercent === null ? '—' : comparison.receivedDeltaPercent.toFixed(2) + '%', result.failedRequests?.length > 0 ? 'DIAGNOSTIC BLOCKED' : comparison.ceilings === null ? 'REFERENCE ONLY' : comparison.exceeded.length === 0 ? 'PASS' : 'FAIL'].join(' | ') + ' |'),
    '',
    'Ingestion estimates (warm-cycle bytes × 120 cycles/hour; excludes maintenance, web, TLS and idle periods):',
    '',
    ...scenarios.filter(({ name }) => ['night-empty', 'night-alerts', 'running'].includes(name)).map(({ name, total, samples }) => {
      const hourly = (total.receivedBytes - samples[0].receivedBytes) / (samples.length - 1) * 120;
      return '- ' + name + ': ' + (hourly / 1e6).toFixed(2) + ' MB/h; ' + (hourly * 720 / 1e9).toFixed(2) + ' GB/30d if continuously sustained.';
    }),
    '',
    '### Additional service operations',
    '',
    '| Scenario / operation | DB → client bytes | Client → DB bytes | DataRows |',
    '|---|---:|---:|---:|',
    ...scenarios.filter(({ name }) => serviceScenarios.includes(name)).flatMap(({ name, samples }) => samples.map((sample) =>
      '| ' + [name + ' / ' + sample.label, sample.receivedBytes, sample.sentBytes, sample.dataRows].join(' | ') + ' |')),
    '',
    'Telegram retains its independent enforced budgets. Native ingestion, maintenance and finalization establish new protocol references; their former TypeScript ceilings are diagnostic only. Web transfer is measured without ceilings pending a successful reference; every tested HTTP endpoint must return 200. The earlier failed-request diagnostic reference is retained for provenance.',
    '',
    ...report.diagnosticBlockers.map(({ phase, label, status, body }) => '- WEB BLOCKER: ' + phase + ' / ' + label + ' HTTP ' + status + ' — ' + body.replaceAll('\n', ' ').slice(0, 200)),
    '',
    '### Canonicalization replay experiment',
    '',
    '| Variant | DB → client bytes | Client → DB bytes | DataRows | Evidence rows read | Stops written | CPU ms |',
    '|---|---:|---:|---:|---:|---:|---:|',
    ...Object.entries(canonicalizationStudy?.totals ?? {}).map(([name,t]) =>
      '| '+[name,t.receivedBytes,t.sentBytes,t.dataRows,t.evidenceRows,t.stopRowsWritten,Math.round(t.cpuMs)].join(' | ')+' |'),
    '',
    canonicalizationStudy?.scope ?? 'Canonicalization experiment incomplete.',
    '',
    '### Bounded replay checkpoint',
    '| Round | Evidence read | Full replay rows | Max page | Peak serialized checkpoint bytes |',
    '|---|---:|---:|---:|---:|',
    ...(canonicalizationStudy?.boundedReplay?.samples ?? []).map(s=>'| '+[s.label,s.rowsFetched,s.oracleRows,s.maxPageRows,s.peakCheckpointBytes].join(' | ')+' |'),
    '',
    '### Isolated canonical reducer memory',
    '',
    '| Strategy | Cold peak heap | Warm peak heap | Process peak RSS | Warm evidence rows |',
    '|---|---:|---:|---:|---:|',
    ...['full','bounded'].filter(k=>canonicalizationStudy?.memory?.[k]).map(k=>{
      const m=canonicalizationStudy.memory[k];
      return '| '+[k,m.rounds[0].memoryPeak.heapUsed,m.rounds[1].memoryPeak.heapUsed,m.processMaxRssBytes,m.rounds[1].rowsFetched].join(' | ')+' |';
    }),
    '',
    '### Transactional evidence version study',
    '',
    '| Workload | DB → client bytes | SQL execution ms | WAL bytes | Shared blocks |',
    '|---|---:|---:|---:|---:|',
    ...['control','candidate','groupedControl','groupedCandidate'].filter(k=>canonicalizationStudy?.versionStudy?.[k]).map(k=>{
      const v=canonicalizationStudy.versionStudy[k];
      return '| '+[k,v.receivedBytes,v.sql.exec_ms.toFixed(1),v.walBytes,v.sql.blocks].join(' | ')+' |';
    }),
    '',
    ...['hash','version'].filter(k=>canonicalizationStudy?.versionStudy?.reads?.[k]).map(k=>{
      const v=canonicalizationStudy.versionStudy.reads[k];
      return '- '+k+' validation: '+v.sql.exec_ms.toFixed(1)+' SQL ms, '+v.receivedBytes+' DB → client bytes, '+v.sql.blocks+' shared blocks.';
    }),
    '',
    'Ingestion reference commit: ' + baseline.sourceCommit + '; service reference commit: ' + serviceBaseline.sourceCommit + '. Historical byte ceilings allow small protocol variation; row/call ceilings are structural. Native thresholds must be set from validated repeated native runs.',
    '',
    ...violations.map(({ scenario, metric, actual, ceiling }) => '- FAIL ' + scenario + ': ' + metric + ' ' + actual + ' > ' + ceiling),
    ...unexpectedWebFailures.map(({ phase, label, status }) => '- FAIL unexpected web error: ' + phase + ' / ' + label + ' HTTP ' + status),
    scenarios.length !== expectedScenarios.length ? 'Incomplete workload; do not use partial results as a reference.' : violations.length === 0 && unexpectedWebFailures.length === 0 ? 'All enforced transfer budgets passed; see diagnostic blockers above.' : 'Transfer or web regression detected.',
    '',
  ].join('\n');
  await writeFile(join(output, 'database-transfer.md'), markdown);
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, markdown);
}

try {
  console.log('Preparing disposable PostgreSQL schema');
  await admin.connect();
  await admin.query('REVOKE ALL ON SCHEMA public FROM PUBLIC');
  await admin.query('GRANT CREATE ON DATABASE atodotren_transfer TO atodotren_migration_admin');
  await migrateToLatest({
    connection: {
      url: migratorUrl, sslMode: 'disable', poolMax: 2,
      connectionTimeoutMs: 5_000, idleTimeoutMs: 5_000, statementTimeoutMs: 30_000,
      applicationName: 'atodotren-transfer-migrate',
    },
    migrationsDirectory: resolve('migrations'),
  });
  await admin.query('CREATE EXTENSION IF NOT EXISTS pg_stat_statements');
  // Calibration: verify framing, byte direction and exact DataRow count
  // with a real query, before collecting workload measurements.
  console.log('Calibrating metering proxy');
  const calibration = await createPostgresMeter(workerUrl);
  const probe = new Client({ connectionString: calibration.url, ssl: false });
  try {
    await probe.connect();
    const before = calibration.snapshot();
    const rows = await probe.query("SELECT repeat('x', 8192) FROM generate_series(1, 5)");
    const measured = difference(calibration.snapshot(), before);
    assert.equal(rows.rowCount, 5);
    assert.equal(measured.dataRows, 5);
    assert.ok(measured.dataRowBytes >= 5 * 8192 && measured.receivedBytes > measured.sentBytes);
  } finally {
    try { await probe.end(); } finally { await calibration.close(); }
  }

  console.log('Importing synthetic static GTFS');
  const seed = new Pool({ connectionString: workerUrl, ssl: false, max: 2 });
  try {
    const path = await buildTransferFixture(directory);
    const imported = await importStaticFeed({
      pool: seed, source: { kind: 'file', path }, temporaryDirectory: directory,
      mapping: {
        ...renfeMadridMapping,
        canaries: {
          requiredLineCodes: ['C-1'], requiredStationPublicIds: ['atocha', 'aeropuerto-t4'],
          minimumStations: 3, minimumTrips: tripCount, requireReferencedShapes: true,
        },
      },
    });
    assert.equal(imported.result, 'imported', JSON.stringify(imported));
    assert.equal(imported.retained.trips, tripCount);
    assert.equal(imported.retained.stopTimes, tripCount * stopsPerTrip);
    // Verify the real SQL candidate contract outside the measured workload.
    const exact = { tripId: '10TRIP-METER-0320', routeId: '10T0001C1', scheduleRelationship: 'SCHEDULED' };
    const exactIndex = await loadStaticMatchIndex(seed, [exact]);
    assert.equal(exactIndex.candidates.length, 1);
    assert.equal(matchTrip(exactIndex, exact).disposition, 'active-exact-trip');
    const fallback = { tripId: 'unknown', routeId: '10T0001C1', startTime: '09:00:00', scheduleRelationship: 'SCHEDULED' };
    const fallbackIndex = await loadStaticMatchIndex(seed, [fallback]);
    assert.equal(fallbackIndex.candidates.length, 1);
    assert.equal(matchTrip(fallbackIndex, fallback).candidate?.tripId, exact.tripId);
    const alertIndex = await loadStaticMatchIndex(seed, [], ['10T0001C1'], ['10STOP-A']);
    assert.equal(alertIndex.candidates.length, 0);
    assert.ok(alertIndex.alertRoutes.has('10T0001C1'));
    assert.ok(alertIndex.alertStops.has('10STOP-A'));
  } finally { await seed.end(); }

  // The immutable partition guard is relative to the real DB date. Use that
  // date and fixed time-of-day, with a simulated clock advancing 30s/cycle.
  const date = (await admin.query('SELECT current_date::text AS date')).rows[0].date;
  for (const [name, hour] of [['night-empty', '02'], ['night-alerts', '03'], ['running', '10']]) {
    const summary = await measure(name, (_pool, sample, meteredUrl) => nativeIngest(name, date, hour, meteredUrl, sample));
    assert.equal(summary.samples.length, cycles, 'Simulated clock must exercise every cycle');
  }

  await measure('maintenance', async (_pool, sample, meteredUrl) => {
    const clock = Date.parse(date + 'T09:00:00Z');
    const result = await nativeAudit(meteredUrl, directory, 'maintenance', {
      instants: Array.from({length: 3}, (_, i) => new Date(clock + i * 300000).toISOString()),
      finalizeAfter: '04:30', finalizeBefore: '06:30', pilotRetention: false
    });
    sample('three-maintenance-cycles');
    assert.deepEqual(result.report, {cyclesAttempted: 3, operationFailures: 0, finalizationAttempts: 0, stoppedBySignal: false});
    assert.equal(result.events.length, 9);
    assert.ok(result.events.every(e => e.success));
    return result.report;
  });
  await auditAdditionalServices({ admin, workerUrl, telegramUrl, webUrl, directory, date, measure });
  assert.deepEqual(scenarios.map(({ name }) => name).sort(), [...expectedScenarios].sort(), 'Every reference scenario must run');
  assert.deepEqual(violations, [], 'Database transfer regression: see transfer report');
  assert.deepEqual(unexpectedWebFailures, [], 'Unexpected web HTTP failures: see transfer report');
  canonicalizationStudy = await auditCanonicalization({admin,workerUrl,directory,date});
} finally {
  try { await writeReport(); }
  finally {
    try { await admin.end(); }
    finally { await rm(directory, { recursive: true, force: true }); }
  }
}
