import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { URL } from 'node:url';
import { cycleMs } from './database-transfer-workload.mjs';

const run = promisify(execFile);
export const nativeAuditBinary = resolve('crates/worker-native/target/release/atodotren-native');
const databases = new Set(['/atodotren_audit', '/atodotren_audit_retention', '/atodotren_audit_upgrade', '/atodotren_transfer']);

// Audit-only entry points with an explicit, fixed allowlist. No production
// environment is inherited; the Rust connector independently validates it.
export async function nativeAudit(databaseUrl, directory, command, fixture, extra = []) {
  const url = new URL(databaseUrl);
  assert.equal(url.hostname, '127.0.0.1');
  assert.equal(url.username, 'atodotren_worker');
  assert.ok(databases.has(url.pathname), 'Non-disposable native audit database');
  assert.ok(['worker-core-committed', 'maintenance', 'analytics', 'canonicalize', 'static-index', 'match-full'].includes(command));
  const file = join(directory, command + '.json');
  await writeFile(file, JSON.stringify(fixture));
  const { stdout } = await run(nativeAuditBinary, [command, file, '1', ...extra], {
    env: { PATH: process.env.PATH, TZ: 'UTC', TEST_WORKER_DATABASE_URL: url.toString() },
    timeout: 240_000, maxBuffer: 128 * 1024 * 1024
  });
  return JSON.parse(stdout).result;
}

// Explicit capture timestamps are essential for partition/retention tests.
// This calls the Rust committed fixture path, not a wall-clock HTTP daemon.
// Its diagnostic snapshots are intentionally not used for wire budgets.
export async function seedNativeHistory({ databaseUrl, directory, label, workload, alertEvery = 2 }) {
  const dir = await mkdtemp(join(directory, 'native-' + label + '-'));
  try {
    const feeds = [];
    let bytes = 0;
    for (const [cycle, batch] of workload.feeds.entries()) {
      for (const [kind, body] of Object.entries(batch)) {
        if (kind === 'service_alerts' && cycle % alertEvery !== 0) continue;
        const file = feeds.length + '.pb';
        await writeFile(join(dir, file), body);
        feeds.push({ file, kind, capturedAt: new Date(workload.start + cycle * cycleMs).toISOString(), outage: false });
        bytes += body.length;
      }
    }
    const { totals } = await nativeAudit(databaseUrl, dir, 'worker-core-committed', { feeds }, [join(dir, 'spool.sqlite')]);
    assert.equal(totals.polls, feeds.length);
    assert.equal(totals.postgres, feeds.length);
    assert.equal(totals.spooled, 0);
    assert.equal(totals.invalid, 0);
    assert.equal(totals.unmatched, 0);
    const expected = workload.scenario === 'running' ? workload.count * 2 * workload.trains
      : workload.scenario === 'night-alerts' ? Math.ceil(workload.count / alertEvery) : 0;
    assert.equal(totals.matchedMadrid, expected);
    if (workload.scenario === 'running') assert.ok(totals.evidenceInserted + totals.evidenceRepeated > 0, 'Running fixture must persist or deduplicate evidence');
    return { ...totals, cyclesAttempted: workload.count, successfulCycles: workload.count, postgresPersistedFeeds: feeds.length, responseBytes: bytes };
  } finally { await rm(dir, { recursive: true, force: true }); }
}

export async function finalizeNativeHistory({ databaseUrl, directory, serviceDate, now, expectedJourneys }) {
  const maintenance = await nativeAudit(databaseUrl, directory, 'maintenance', {
    instants: [now.toISOString()], finalizeAfter: '00:00', finalizeBefore: '00:01', pilotRetention: false
  });
  assert.deepEqual(maintenance.report, { cyclesAttempted: 1, operationFailures: 0, finalizationAttempts: 0, stoppedBySignal: false });
  assert.deepEqual(maintenance.events.map(e => e.kind), ['canonicalize', 'close-journeys', 'aggregate']);
  assert.ok(maintenance.events.every(e => e.success));
  assert.equal(maintenance.events[0].counts.journeysCreated, expectedJourneys);
  assert.equal(maintenance.events[1].counts.journeysClosed, expectedJourneys);
  const { reports } = await nativeAudit(databaseUrl, directory, 'analytics', { operations: [
    { kind: 'finalize', serviceDate, now: now.toISOString(), limit: 7, retentionMode: 'none' }
  ] });
  const result = reports[0];
  assert.deepEqual(result.errors, []);
  assert.equal(result.serviceDays.length, 1);
  assert.equal(result.serviceDays[0].status, 'verified');
  return result;
}
