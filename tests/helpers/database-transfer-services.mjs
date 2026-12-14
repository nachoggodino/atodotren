import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { createConnection, createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';
import { Buffer } from 'node:buffer';
import { URL } from 'node:url';
import { nativeAuditBinary, nativeAudit, seedNativeHistory } from './native-history-fixture.mjs';
import { createServer as createHttpServer } from 'node:http';
import { promisify } from 'node:util';
import { createInterface } from 'node:readline';
import { writeFile } from 'node:fs/promises';
import { endpoints, feedFor, runningTrains } from './database-transfer-workload.mjs';

export const serviceScenarios = ['finalization', 'telegram-idle', 'telegram-reports', 'web'];

async function seedRunningDay(databaseUrl, directory, serviceDate, now, label) {
  const start = now.getTime();
  const feeds = [Object.fromEntries(endpoints.map(({kind}) => [kind, feedFor('running', kind, start, serviceDate)]))];
  const report = await seedNativeHistory({databaseUrl, directory, label, workload: {
    start, feeds, count: 1, scenario: 'running', trains: runningTrains
  }});
  assert.equal(report.postgresPersistedFeeds, 3);
  const canonical = await nativeAudit(databaseUrl, directory, 'canonicalize', {options: [{serviceDate, limit: 100}]});
  assert.deepEqual(canonical.reports[0].errors, {});
}

async function nativeTelegramTransfer({admin,scenario,meteredUrl,directory,now,date,sample}) {
  const url=new URL(meteredUrl);
  assert.equal(url.hostname,'127.0.0.1');assert.equal(url.username,'atodotren_telegram');assert.equal(url.pathname,'/atodotren_transfer');
  let messages=0;
  const server=createHttpServer(async(req,res)=>{
    assert.equal(req.method,'POST');assert.equal(req.url,'/botfake-token/sendMessage');
    const chunks=[];for await(const chunk of req)chunks.push(chunk);
    const body=JSON.parse(Buffer.concat(chunks).toString());
    assert.equal(body.chat_id,'202');assert.equal(body.parse_mode,'HTML');
    assert.match(body.text,/Daily operations digest/u);
    res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({ok:true,result:{message_id:++messages}}));
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  try{
    const fixture=join(directory,scenario+'.json');
    await writeFile(fixture,JSON.stringify({scenario,base:'http://127.0.0.1:'+server.address().port,now:now.toISOString(),date}));
    const health=async at=>admin.query('UPDATE operations.ingest_health SET last_durable_cycle_at=$1,last_postgres_cycle_at=$1,consecutive_failures=0',[at]);
    if(scenario==='telegram-idle')await health(now);
    const pending=promisify(execFile)(nativeAuditBinary,['telegram-transfer',fixture,'1'],{
      env:{PATH:process.env.PATH,TZ:'UTC',TEST_TELEGRAM_DATABASE_URL:meteredUrl},
      timeout:120000,maxBuffer:16*1024*1024
    });
    let eventCount=0,eventError;
    const child=pending.child;
    child.stdin.on('error',error=>{eventError??=error;});
    const lines=createInterface({input:child.stderr});
    lines.on('line',async line=>{
      if(eventError)return;
      try{
        const event=JSON.parse(line);
        assert.equal(event.event,'telegram.transfer');
        sample(event.label);eventCount++;
        if(scenario==='telegram-idle'&&eventCount<6)await health(new Date(now.getTime()+eventCount*60000));
        child.stdin.write('sampled\n');
      }catch(error){eventError=error;child.kill('SIGTERM');child.stdin.end();}
    });
    const {stdout}=await pending;
    if(eventError)throw eventError;
    const result=JSON.parse(stdout).result;
    assert.equal(eventCount,scenario==='telegram-idle'?6:7);
    assert.equal(messages,scenario==='telegram-idle'?0:1);
    return {...result,fakeMessages:messages};
  }finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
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
  await seedRunningDay(workerUrl, directory, previousDate, new Date(previousDate + 'T10:00:00Z'), 'previous-day');
  const prepared = await nativeAudit(workerUrl, directory, 'maintenance', {
    instants: [finalizeAt.toISOString()], finalizeAfter: '00:00', finalizeBefore: '00:01', pilotRetention: false
  });
  assert.equal(prepared.report.operationFailures, 0);
  assert.equal(prepared.report.finalizationAttempts, 0);
  assert.equal(prepared.events.find(e => e.kind === 'close-journeys').counts.journeysClosed, runningTrains);

  await measure('finalization', async (_pool, sample, meteredUrl) => {
    const {reports} = await nativeAudit(meteredUrl, directory, 'analytics', {operations: [{kind: 'finalize', serviceDate: previousDate, now: finalizeAt.toISOString(), limit: 7, retentionMode: 'none'}]});
    const result = reports[0];
    sample('finalize-one-complete-service-day');
    assert.deepEqual(result.errors, []);
    assert.equal(result.serviceDays.length, 1);
    assert.equal(result.serviceDays[0].status, 'verified');
    return { serviceDate: previousDate, serviceDays: result.serviceDays, months: result.months };
  });

  await measure('telegram-idle', (_pool, sample, meteredUrl) => nativeTelegramTransfer({
    admin,scenario:'telegram-idle',meteredUrl,directory,now:new Date(date+'T00:00:00Z'),date:previousDate,sample
  }), telegramUrl);
  await measure('telegram-reports', (_pool, sample, meteredUrl) => nativeTelegramTransfer({
    admin,scenario:'telegram-reports',meteredUrl,directory,now:new Date(date+'T05:30:00Z'),date:previousDate,sample
  }), telegramUrl);

  // The actual web repository filters vehicle freshness using real time. Seed
  // a fresh snapshot after the historical workloads (never alter product SQL).
  const liveDate = (await admin.query("SELECT (clock_timestamp() AT TIME ZONE 'Europe/Madrid')::date::text AS date")).rows[0].date;
  await admin.query('DELETE FROM ingest.live_vehicle_state');
  await seedRunningDay(workerUrl, directory, liveDate, new Date(), 'web-live');
  const active = await admin.query('SELECT count(*)::int AS count FROM api.active_live_vehicle');
  assert.equal(active.rows[0].count, runningTrains, 'Web fixture must include fresh real vehicles');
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
