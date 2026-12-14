import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { createConnection, createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { URL } from 'node:url';
import { Pool } from 'pg';
import { canonicalizeJourneys, closeJourneys } from '@atodotren/canonical-journeys';
import { OutageSpool, runIngest } from '@atodotren/gtfs-realtime';
import { nativeAudit } from './native-history-fixture.mjs';
import { ReportingService } from '@atodotren/worker/reporting-service';
import { pilotReport, statusReport } from '@atodotren/worker/reporting-operations';
import { ResourceCollector } from '@atodotren/worker/resources';
import { deliverIngestionIncidents } from '@atodotren/worker/telegram-alerts';
import { loadTelegramOperationsConfig } from '@atodotren/worker/telegram-config';
import { TelegramOperationalMonitor } from '@atodotren/worker/telegram-monitor';
import { runDigestCheck } from '@atodotren/worker/telegram-scheduler';
import { TelegramStateStore } from '@atodotren/worker/telegram-state';
import { TelegramBotApi } from '@atodotren/worker/telegram-transport';
import { cycleMs, endpoints, feedFor, runningTrains } from './database-transfer-workload.mjs';

export const serviceScenarios = ['finalization', 'telegram-idle', 'telegram-reports', 'web'];

async function seedRunningDay(pool, directory, serviceDate, now, label) {
  const spool = new OutageSpool(join(directory, label + '.sqlite'), 64 * 1024 * 1024);
  try {
    const report = await runIngest({
      pool, spool, cycles: 1,
      config: {
        endpoints, requestTimeoutMs: 10_000, maxResponseBytes: 32 * 1024 * 1024,
        cycleIntervalMs: cycleMs, alertIntervalMs: 60_000, failureThreshold: 3,
        matchingRateMinimum: 0.02, matchingRateRecoveryMinimum: 0.05, matchingRecoveryThreshold: 3,
        malformedRateMaximum: 0.25, spoolWarningRatio: 0.75, staleAfterMs: 120_000,
      },
      now: () => now,
      fetchImplementation: async (url) => new globalThis.Response(
        feedFor('running', new URL(String(url)).pathname.slice(1), now.getTime(), serviceDate),
        { status: 200 },
      ),
    });
    assert.equal(report.successfulCycles, 1);
    assert.equal(report.postgresPersistedFeeds, 3);
    assert.equal(report.matchedMadrid, 2 * runningTrains);
    assert.equal(report.spooledFeeds, 0);
    const canonical = await canonicalizeJourneys({ pool, serviceDate, limit: 100 });
    assert.deepEqual(canonical.errors, {});
  } finally { spool.close(); }
}

function telegramDependencies(pool, url, directory, getNow) {
  const config = loadTelegramOperationsConfig({
    NODE_ENV: 'test', DATABASE_URL: url, DATABASE_SSL_MODE: 'disable',
    TELEGRAM_OPERATIONS_ENABLED: 'true', TELEGRAM_BOT_TOKEN: 'fixture-token',
    TELEGRAM_ALLOWED_USER_ID: '101', TELEGRAM_PRIVATE_CHAT_ID: '202',
    TELEGRAM_API_BASE_URL: 'http://127.0.0.1:4020',
  });
  const reporting = new ReportingService(pool, getNow);
  const state = new TelegramStateStore({ pool, reportVersion: config.reportVersion,
    retentionDays: config.deliveryRetentionDays, callbackTtlMs: config.callbackTtlMs });
  const collector = new ResourceCollector({ reporting, spoolPath: join(directory, 'running.sqlite') });
  const resources = {
    async collect() {
      const actual = await collector.collect();
      assert.equal(actual.databaseBytes.available, true, 'Resource collector must read the real database size');
      // Keep DB reads real, but do not let CI host CPU/disk/memory variability
      // generate unrelated incidents or change SQL branches.
      const healthy = { available: true, value: 0.1 };
      return { ...actual, generatedAt: getNow().toISOString(),
        hostCpuRatio: healthy, hostMemoryRatio: healthy,
        hostDiskFreeRatio: { available: true, value: 0.5 },
        spoolBytes: { available: true, value: 2048 },
      };
    },
    trend: () => [],
  };
  let messages = 0;
  const telegram = new TelegramBotApi({ token: 'fixture-token', baseUrl: config.apiBaseUrl,
    fetchImplementation: async () => new globalThis.Response(JSON.stringify({
      ok: true, result: { message_id: ++messages },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
  });
  const monitor = new TelegramOperationalMonitor({ reporting, resources, state, telegram, config });
  return { reporting, resources, state, telegram, config, monitor, messageCount: () => messages };
}

async function freePort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function tcpReady(port) {
  return new Promise((resolve) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', () => { socket.destroy(); resolve(false); });
  });
}

async function webWorkload(databaseUrl, sample, serviceDate, previousDate, lineSlug) {
  const require = createRequire(resolve('apps/web/package.json'));
  const next = require.resolve('next/dist/bin/next');
  const port = await freePort();
  const child = spawn(process.execPath, [next, 'start', '-H', '127.0.0.1', '-p', String(port)], {
    cwd: resolve('apps/web'),
    env: { ...process.env, NODE_ENV: 'production', NEXT_TELEMETRY_DISABLED: '1',
      WEB_DATA_MODE: 'postgres', WEB_DATABASE_URL: databaseUrl,
      WEB_DATABASE_SSL_MODE: 'disable', WEB_ALLOW_INSECURE_DATABASE_TLS: 'true',
      WEB_DATABASE_POOL_MAX: '5', WEB_DATABASE_STATEMENT_TIMEOUT_MS: '30000',
    },
    stdio: 'inherit',
  });
  try {
    let ready = false;
    for (let attempt = 0; attempt < 120; attempt += 1) {
      assert.equal(child.exitCode, null, 'Next.js exited before serving requests');
      if (await tcpReady(port)) { ready = true; break; }
      await delay(250);
    }
    assert.ok(ready, 'Next.js benchmark server did not start');
    await delay(1000);
    sample('idle-before-requests');
    const actions = [
      ['landing', '/es'],
      ['live-network-page', '/es/live'],
      ['live-network-api', '/api/v1/live/network'],
      ['live-line-api', '/api/v1/live/lines/' + encodeURIComponent(lineSlug)],
      ['live-station-api', '/api/v1/live/stations/atocha'],
      ['history-page', '/es/explore?from=' + previousDate + '&to=' + previousDate],
      ['history-network-api', '/api/v1/history/network?from=' + previousDate + '&to=' + previousDate],
      ['history-heatmap', '/api/v1/history/heatmap?context=network&contextKey=madrid&type=hour-weekday&from=' + previousDate + '&to=' + previousDate],
      ['current-day-matrix', '/api/v1/history/matrix/' + encodeURIComponent(lineSlug) + '?date=' + serviceDate],
    ];
    const responses = [];
    const failedRequests = [];
    for (const phase of ['cold', 'warm']) {
      for (const [label, path] of actions) {
        const response = await globalThis.fetch('http://127.0.0.1:' + port + path, { signal: globalThis.AbortSignal.timeout(45_000) });
        const body = await response.text();
        // Record failures while measuring the remaining independent paths.
        // The enclosing audit fails CI on every non-200 response.
        if (response.status !== 200) {
          const failure = { phase, label, status: response.status, body: body.slice(0, 500) };
          failedRequests.push(failure);
          console.warn('::warning title=Web diagnostic blocker::' + label + ' returned HTTP ' + response.status);
        }
        if (response.status === 200 && label === 'live-network-api') {
          const data = JSON.parse(body);
          assert.equal(data.lines.reduce((sum, line) => sum + line.activeTrains, 0), runningTrains);
        }
        if (response.status === 200 && label === 'current-day-matrix') {
          assert.ok(JSON.parse(body).cells.length > 0, 'Matrix must contain actual journey stops');
        }
        if (response.status === 200 && label === 'live-station-api') {
          const data = JSON.parse(body);
          assert.equal(data.context.slug.es, 'atocha');
          assert.ok(Array.isArray(data.stationInsights.delayTrend));
        }
        if (response.status === 200 && label === 'history-heatmap') {
          const data = JSON.parse(body);
          assert.equal(data.type, 'hour-weekday');
          assert.ok(data.cells.some((cell) => cell.scheduled > 0), 'Historical heatmap must contain scheduled opportunities');
        }
        responses.push({ phase, label, status: response.status });
        sample(phase + ':' + label);
      }
    }
    await delay(1000);
    sample('idle-after-requests');
    return { responses, failedRequests, idleObservationSeconds: 2, actualHttpServer: true };
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const closed = once(child, 'close');
      child.kill('SIGTERM');
      const timer = globalThis.setTimeout(() => child.kill('SIGKILL'), 5000);
      try { await closed; } finally { globalThis.clearTimeout(timer); }
    }
  }
}

export async function auditAdditionalServices({ admin, workerUrl, telegramUrl, webUrl, directory, date, measure }) {
  // Seed the previous service day outside the measured window, including real
  // evidence. Finalization must verify all scheduled opportunities, not merely
  // exercise an empty/no-op invocation.
  const previousDate = (await admin.query("SELECT (current_date - 1)::text AS date")).rows[0].date;
  const finalizeAt = new Date(date + 'T04:00:00Z');
  const seed = new Pool({ connectionString: workerUrl, ssl: false, max: 2 });
  try {
    await seedRunningDay(seed, directory, previousDate, new Date(previousDate + 'T10:00:00Z'), 'previous-day');
    const closed = await closeJourneys({ pool: seed, serviceDate: previousDate, now: finalizeAt, limit: 100 });
    assert.deepEqual(closed.errors, {});
  } finally { await seed.end(); }

  await measure('finalization', async (_pool, sample, meteredUrl) => {
    const {reports} = await nativeAudit(meteredUrl, directory, 'analytics', {operations: [{kind: 'finalize', serviceDate: previousDate, now: finalizeAt.toISOString(), limit: 7, retentionMode: 'none'}]});
    const result = reports[0];
    sample('finalize-one-complete-service-day');
    assert.deepEqual(result.errors, []);
    assert.equal(result.serviceDays.length, 1);
    assert.equal(result.serviceDays[0].status, 'verified');
    return { serviceDate: previousDate, serviceDays: result.serviceDays, months: result.months };
  });

  await measure('telegram-idle', async (pool, sample, meteredUrl) => {
    let clock = Date.parse(date + 'T00:00:00Z');
    const deps = telegramDependencies(pool, meteredUrl, directory, () => new Date(clock));
    // The production maintenance loop runs these four operations each minute.
    for (let cycle = 0; cycle < 6; cycle += 1) {
      const now = new Date(clock);
      // A healthy concurrently running ingestion worker is represented by its
      // latest successful cycle; admin setup traffic is outside the meter.
      await admin.query('UPDATE operations.ingest_health SET last_durable_cycle_at = $1, last_postgres_cycle_at = $1, consecutive_failures = 0', [now]);
      await Promise.all([
        deliverIngestionIncidents({ ...deps, now }),
        deps.monitor.evaluate(now),
        runDigestCheck({ ...deps, now }),
        deps.state.prune(),
      ]);
      sample('minute-' + (cycle + 1));
      clock += 60_000;
    }
    assert.equal(deps.messageCount(), 0, 'Healthy idle monitoring must not emit incidents');
    return { minutes: 6, fakeMessages: deps.messageCount() };
  }, telegramUrl);

  await measure('telegram-reports', async (pool, sample, meteredUrl) => {
    const now = new Date(date + 'T05:30:00Z');
    const deps = telegramDependencies(pool, meteredUrl, directory, () => now);
    const daily = await deps.reporting.daily(previousDate);
    assert.equal(daily.finalization.status, 'verified');
    sample('daily-report');
    const lines = await deps.reporting.lineCandidates('C1');
    assert.ok(lines.length > 0);
    await deps.reporting.line(lines[0].id, previousDate);
    sample('line-report-and-lookup');
    const stations = await deps.reporting.stationCandidates('Atocha');
    assert.ok(stations.length > 0);
    await deps.reporting.station(stations[0].id, previousDate);
    sample('station-report-and-lookup');
    await statusReport(deps.reporting);
    sample('status-report');
    await pilotReport(deps.reporting);
    sample('pilot-report');
    const decision = await runDigestCheck({ ...deps, now });
    assert.equal(decision, 'normal');
    sample('daily-digest');
    await runDigestCheck({ ...deps, now });
    sample('already-delivered-digest-check');
    assert.equal(deps.messageCount(), 1);
    return { fakeMessages: deps.messageCount(), decision };
  }, telegramUrl);

  // The actual web repository filters vehicle freshness using real time. Seed
  // a fresh snapshot after the historical workloads (never alter product SQL).
  const liveDate = (await admin.query("SELECT (clock_timestamp() AT TIME ZONE 'Europe/Madrid')::date::text AS date")).rows[0].date;
  const liveSeed = new Pool({ connectionString: workerUrl, ssl: false, max: 2 });
  try {
    await admin.query('DELETE FROM ingest.live_vehicle_state');
    await seedRunningDay(liveSeed, directory, liveDate, new Date(), 'web-live');
    const active = await admin.query('SELECT count(*)::int AS count FROM api.active_live_vehicle');
    assert.equal(active.rows[0].count, runningTrains, 'Web fixture must include fresh real vehicles');
  } finally { await liveSeed.end(); }
  const line = await admin.query('SELECT slug FROM api.line_catalog WHERE network_slug = $1', ['madrid']);
  assert.equal(line.rows.length, 1, 'Expected one synthetic route');
  // Verify least privilege with the actual login, outside the transfer meter.
  const reader = new Pool({ connectionString: webUrl, ssl: false, max: 1 });
  try {
    const privileges = await admin.query(`
      SELECT has_schema_privilege('atodotren_web', 'analytics', 'USAGE') AS analytics_usage,
        has_table_privilege('atodotren_web', 'analytics.daily_stop_call_hour', 'SELECT') AS analytics_read,
        has_function_privilege('atodotren_web', 'analytics.histogram_sum(integer[])', 'EXECUTE') AS histogram_execute,
        has_function_privilege('atodotren_web', 'analytics.histogram_add(integer[],integer[])', 'EXECUTE') AS transition_execute,
        has_function_privilege('atodotren_web', 'analytics.recompute_daily(date,text)', 'EXECUTE') AS recompute_execute
    `);
    assert.deepEqual(privileges.rows[0], {
      analytics_usage: false, analytics_read: false, histogram_execute: true,
      transition_execute: false, recompute_execute: false,
    });
    await assert.rejects(reader.query('SELECT * FROM analytics.daily_stop_call_hour LIMIT 1'), { code: '42501' });
    await assert.rejects(reader.query('SELECT analytics.histogram_sum(ARRAY[1])'), { code: '42501' });
    const hourly = await reader.query('SELECT delay_histogram FROM api.history_line_hour WHERE service_date = $1::date LIMIT 1', [previousDate]);
    assert.equal(hourly.rows[0]?.delay_histogram.length, 72);
  } finally { await reader.end(); }
  await measure('web', (_pool, sample, meteredUrl) => webWorkload(meteredUrl, sample, liveDate, previousDate, line.rows[0].slug), webUrl);
}
