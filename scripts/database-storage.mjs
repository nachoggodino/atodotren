import { performance } from 'node:perf_hooks';
import { URL } from 'node:url';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { auditStorageUpgrade } from '../tests/helpers/storage-upgrade.mjs';
import { canonicalizeJourneys, closeJourneys } from '@atodotren/canonical-journeys';
import { finalizeAnalytics, DEFAULT_AGGREGATE_ALGORITHM_VERSION } from '@atodotren/worker/analytics';
import { prepareDatabase, workerPool, importFixture, prepareFeeds, runAuditIngest, shiftDate, writeAuditReport,
  workloadVersion, cycles, tripCount, stopsPerTrip } from '../tests/helpers/resource-audit-workload.mjs';

const directory = await mkdtemp(join(tmpdir(), 'atodotren-storage-'));
const baseline = JSON.parse(await readFile(new URL('../tests/fixtures/database-storage-baseline.json', import.meta.url), 'utf8'));
assert.equal(baseline.workloadVersion, workloadVersion);
const snapshots = [];
const retention = [];
const retentionProbeSnapshots = [];
let retentionPlan = null;
let retentionProbe = null;
let upgrade = null;
const days = [];
const admin = await prepareDatabase();
const pool = workerPool();
let complete = false;

// Only physical leaf tables, not partitioned parents; TOAST includes its own
// index. Exact row counts are taken separately, outside worker measurements.
async function snapshot(label, db = admin, collection = snapshots) {
  const result = await db.query(`
    SELECT n.nspname AS schema, c.relname AS relation, root.relname AS family,
      pg_relation_size(c.oid)::text AS heap,
      pg_indexes_size(c.oid)::text AS indexes,
      CASE WHEN c.reltoastrelid = 0 THEN 0 ELSE pg_total_relation_size(c.reltoastrelid) END::text AS toast,
      pg_total_relation_size(c.oid)::text AS total
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_class root ON root.oid = COALESCE(pg_partition_root(c.oid), c.oid::regclass)
    WHERE c.relkind = 'r' AND n.nspname IN ('gtfs_static','core','ingest','analytics','operations')
    ORDER BY n.nspname, root.relname, c.relname`);
  const relations = result.rows.map((r) => ({ ...r, heap: Number(r.heap), indexes: Number(r.indexes), toast: Number(r.toast), total: Number(r.total) }));
  const families = {};
  for (const r of relations) {
    const name = r.schema + '.' + r.family;
    const entry = families[name] ??= { heap: 0, indexes: 0, toast: 0, total: 0, relations: 0 };
    for (const field of ['heap', 'indexes', 'toast', 'total']) entry[field] += r[field];
    entry.relations += 1;
  }
  // Exact family counts, including partitions, with identifiers sourced only from pg_catalog.
  for (const [name, entry] of Object.entries(families)) {
    const quoted = name.split('.').map((part) => '"' + part.replaceAll('"', '""') + '"').join('.');
    entry.rows = Number((await db.query('SELECT count(*)::text AS rows FROM ' + quoted)).rows[0].rows);
  }
  const databaseBytes = Number((await db.query('SELECT pg_database_size(current_database())::text AS bytes')).rows[0].bytes);
  const applicationBytes = relations.reduce((sum, r) => sum + r.total, 0);
  const previous = collection.at(-1);
  const schemas = {};
  for (const r of relations) schemas[r.schema] = (schemas[r.schema] ?? 0) + r.total;
  const referenceBytes = Math.max(...baseline.runs.map(run => run.stages.find(stage => stage.label === label)?.applicationBytes ?? 0));
  assert.ok(referenceBytes > 0, 'Unknown reference stage ' + label);
  const stage = { label, databaseBytes, applicationBytes, deltaBytes: previous ? applicationBytes - previous.applicationBytes : null, referenceBytes, referenceDeltaPercent: (applicationBytes/referenceBytes-1)*100, schemas, families, relations };
  collection.push(stage);
  console.log('STORAGE_STAGE ' + JSON.stringify({ label, databaseBytes, applicationBytes, deltaBytes: stage.deltaBytes, schemas }));
  const top = Object.entries(families).sort((a,b) => b[1].total-a[1].total).slice(0,12);
  for (const [family, entry] of top) console.log('STORAGE_FAMILY ' + JSON.stringify({ label, family, ...entry }));
  return stage;
}

try {
  const date = (await admin.query('SELECT current_date::text AS date')).rows[0].date;
  await snapshot('migrated-empty');
  await importFixture(pool, directory);
  await snapshot('static-version-1');
  for (const offset of [-2, -1, 0]) {
    const serviceDate = shiftDate(date, offset);
    const ingest = await runAuditIngest({ pool, directory, label: 'day-' + offset,
      workload: prepareFeeds({ date: serviceDate, scenario: 'running', trains: 12, rotate: false }) });
    await snapshot('day-' + offset + '-ingested');
    const canonical = await canonicalizeJourneys({ pool, serviceDate, limit: 100 });
    assert.deepEqual(canonical.errors, {});
    const nextMorning = new Date(shiftDate(serviceDate, 1) + 'T04:00:00Z');
    const closed = await closeJourneys({ pool, serviceDate, now: nextMorning, limit: 100 });
    assert.deepEqual(closed.errors, {});
    const finalized = await finalizeAnalytics({ pool, serviceDate, now: nextMorning, limit: 7, retentionMode: 'none' });
    assert.deepEqual(finalized.errors, []);
    assert.equal(finalized.serviceDays[0].status, 'verified');
    const stage = await snapshot('day-' + offset + '-finalized');
    days.push({ serviceDate, ingest, finalized: finalized.serviceDays[0], applicationBytes: stage.applicationBytes });
  }

  // Probe the real retention planner on the full workload. Its existing
  // watermark/checksum logic can be expensive; preserve a timeout as a
  // diagnostic, not as evidence of a successful drop or a new retention policy.
  const asOf = new Date(shiftDate(date, 8) + 'T12:00:00Z');
  const algorithm = DEFAULT_AGGREGATE_ALGORITHM_VERSION;
  const planner = await pool.connect();
  const planningStarted = performance.now();
  try {
    await planner.query("SET statement_timeout = '20s'");
    const planned = await planner.query(`
      SELECT family, target_date::text AS date, blockers, source_rows::text AS rows
      FROM operations.retention_candidates($1,$2)
      WHERE expired AND family IN ('filtered_payload','stop_evidence') AND source_rows > 0
      ORDER BY target_date,family`, [asOf, algorithm]);
    retentionPlan = { status: 'completed', durationMs: Math.round(performance.now()-planningStarted), targets: planned.rows };
    assert.equal(planned.rows.length, 6);
  } catch (error) {
    if (error.code !== '57014') throw error;
    retentionPlan = { status: 'timeout', timeoutMs: 20000, durationMs: Math.round(performance.now()-planningStarted), code: error.code };
  } finally { await planner.query('RESET statement_timeout'); planner.release(); }
  console.log('STORAGE_PLAN ' + JSON.stringify(retentionPlan));
  const histogram = (await admin.query(`
    SELECT count(*)::int AS rows,
      count(*) FILTER (WHERE array_length(delay_histogram,1)=72)::int AS valid,
      count(*) FILTER (WHERE valid_delay_observations=0)::int AS empty,
      count(*) FILTER (WHERE valid_delay_observations>0)::int AS nonempty,
      avg(pg_column_size(delay_histogram))::float8 AS avg_bytes,
      avg(pg_column_size(delay_histogram)) FILTER (WHERE valid_delay_observations=0)::float8 AS empty_avg_bytes
    FROM analytics.daily_schedule_contribution_storage`)).rows[0];
  assert.ok(histogram.rows > 0 && histogram.rows === histogram.valid);
  assert.ok(histogram.empty > 0 && histogram.nonempty > 0);
  assert.ok(histogram.empty_avg_bytes < 100, 'Sparse histograms must occupy less physical space');
  const logical = (await admin.query(`
    SELECT count(*) FILTER (WHERE array_position(delay_histogram,NULL::integer) IS NOT NULL
      OR array_length(delay_histogram,1)<>72
      OR (SELECT sum(bin) FROM unnest(delay_histogram) AS bin)<>valid_delay_observations)::int AS invalid
    FROM analytics.daily_schedule_contribution`)).rows[0];
  assert.equal(logical.invalid,0,'Read view must reconstruct every bin and observation count');
  const checksumChecks = (await admin.query(`
    SELECT count(*)::int AS total,
      count(*) FILTER (WHERE schedule_contribution_checksum =
        analytics.schedule_contribution_checksum(service_date,aggregate_algorithm_version))::int AS valid
    FROM operations.service_day_finalization WHERE status='verified'`)).rows[0];
  assert.deepEqual(checksumChecks,{total:3,valid:3});
  console.log('STORAGE_HISTOGRAM '+JSON.stringify(histogram));
  const partitions = (await admin.query("SELECT count(*)::int AS count FROM pg_partition_tree('analytics.daily_schedule_contribution_storage') WHERE isleaf")).rows[0].count;
  assert.ok(partitions >= 1, 'Contribution rows must be stored in monthly partitions');
  await importFixture(pool, directory, '-v2');
  await snapshot('static-version-2');

  // Measure successful physical reclamation in a separate disposable DB with
  // the same timetable but only one train / one poll cycle. No gate bypass.
  await admin.query('CREATE DATABASE atodotren_audit_retention');
  const probeAdmin = await prepareDatabase('atodotren_audit_retention');
  const probePool = workerPool('atodotren_audit_retention');
  try {
    await importFixture(probePool, directory);
    const serviceDate = shiftDate(date, -1);
    const ingest = await runAuditIngest({ pool: probePool, directory, label: 'retention-probe',
      workload: prepareFeeds({ date: serviceDate, scenario: 'running', trains: 1, count: 1 }) });
    const canonical = await canonicalizeJourneys({ pool: probePool, serviceDate, limit: 100 });
    assert.deepEqual(canonical.errors, {});
    const nextMorning = new Date(date + 'T04:00:00Z');
    const closed = await closeJourneys({ pool: probePool, serviceDate, now: nextMorning, limit: 100 });
    assert.deepEqual(closed.errors, {});
    const finalized = await finalizeAnalytics({ pool: probePool, serviceDate, now: nextMorning, limit: 7, retentionMode: 'none' });
    assert.deepEqual(finalized.errors, []);
    assert.equal(finalized.serviceDays[0].status, 'verified');
    // Compare the optimized planner to its previous per-evidence contract.
    // Recompute the legacy watermark predicate rather than relying on stored
    // verification hashes. Exercise both intact and changed canonical data.
    async function compareWatermarks(db) {
      const result = await db.query(`
        SELECT candidate.target_date::text AS date,
          'canonical_evidence_watermark_incomplete' = ANY(candidate.blockers) AS actual,
          EXISTS (
            SELECT 1 FROM ingest.stop_evidence AS evidence
            LEFT JOIN core.journey AS journey
              ON journey.service_date=evidence.service_date AND journey.feed_version_id=evidence.feed_version_id
             AND journey.source_trip_id=evidence.source_trip_id AND journey.start_time IS NOT DISTINCT FROM evidence.start_time
            LEFT JOIN operations.service_day_finalization AS finalization
              ON finalization.service_date=evidence.service_date AND finalization.aggregate_algorithm_version=$2
             AND finalization.status='verified'
            WHERE evidence.captured_at >= candidate.target_date::timestamptz
              AND evidence.captured_at < (candidate.target_date+1)::timestamptz
              AND (journey.finalized_at IS NULL OR journey.last_evidence_at IS NULL
                OR journey.last_evidence_at < evidence.captured_at OR finalization.service_date IS NULL
                OR finalization.source_checksum IS DISTINCT FROM analytics.canonical_source_checksum(evidence.service_date))
          ) AS expected
        FROM operations.retention_candidates($1,$2) AS candidate
        WHERE candidate.family='stop_evidence' AND candidate.source_rows>0`,[asOf,algorithm]);
      assert.equal(result.rows.length,1);
      assert.equal(result.rows[0].actual,result.rows[0].expected);
      return result.rows[0].actual;
    }
    assert.equal(await compareWatermarks(probeAdmin),false);
    await probeAdmin.query('BEGIN');
    try {
      await probeAdmin.query("UPDATE operations.service_day_finalization SET source_checksum=repeat('0',64) WHERE service_date=$1",[serviceDate]);
      assert.equal(await compareWatermarks(probeAdmin),true);
    } finally { await probeAdmin.query('ROLLBACK'); }
    // Exercise the pilot's actual destructive path under the real worker role,
    // but roll it back so the strict manual retention probe remains independent.
    const pilot = await probePool.connect();
    try {
      await pilot.query('BEGIN');
      const partition = 'stop_evidence_' + serviceDate.replaceAll('-', '');
      const fingerprint = async () => (await pilot.query(
        'SELECT analytics.canonical_source_checksum($1) AS source, analytics.daily_checksum($1,$2) AS aggregate',
        [serviceDate, algorithm])).rows[0];
      const original = await fingerprint();
      const beforeGrace = new Date(nextMorning.getTime() + 23 * 3600000);
      const afterGrace = new Date(nextMorning.getTime() + 25 * 3600000);
      const early = (await pilot.query('SELECT operations.prune_pilot_ingest($1,$2) AS report',[beforeGrace,algorithm])).rows[0].report;
      assert.ok(!early.dropped.includes(partition),'Pilot must retain evidence within 24h of verification');
      const expired = (await pilot.query('SELECT operations.prune_pilot_ingest($1,$2) AS report',[afterGrace,algorithm])).rows[0].report;
      assert.ok(expired.dropped.includes(partition),JSON.stringify(expired));
      assert.equal((await pilot.query('SELECT to_regclass($1) AS relation',['ingest.'+partition])).rows[0].relation,null);
      assert.deepEqual(await fingerprint(),original,'Pilot must preserve canonical facts and historical aggregates');
      console.log('STORAGE_PILOT '+JSON.stringify({early,expired}));
    } finally { await pilot.query('ROLLBACK'); pilot.release(); }
    const before = await snapshot('retention-probe-before',probeAdmin,retentionProbeSnapshots);
    const targets = (await probePool.query(`
      SELECT family, target_date::text AS date, blockers, source_rows::text AS rows
      FROM operations.retention_candidates($1,$2)
      WHERE expired AND family IN ('filtered_payload','stop_evidence') AND source_rows > 0
      ORDER BY target_date,family`, [asOf, algorithm])).rows;
    assert.equal(targets.length, 2);
    for (const target of targets) {
      const blockers = target.blockers.filter(b => b !== 'authorization_missing');
      assert.deepEqual(blockers, [], 'Retention probe must pass existing guards');
      const started = performance.now();
      await probePool.query('SELECT operations.authorize_retention_partition($1,$2,$3,$4)', [target.family,target.date,asOf,algorithm]);
      const dropped = (await probePool.query('SELECT operations.drop_retention_partition($1,$2,$3,$4) AS report', [target.family,target.date,asOf,algorithm])).rows[0].report;
      assert.equal(dropped.status, 'dropped');
      retention.push({ ...target, status:'dropped', report:dropped, durationMs: Math.round(performance.now()-started) });
      console.log('STORAGE_RETENTION ' + JSON.stringify(retention.at(-1)));
    }
    const cleanup = (await probePool.query('SELECT * FROM operations.cleanup_live_vehicle_state($1,7200,true)', [asOf])).rows[0];
    console.log('STORAGE_LIVE_CLEANUP ' + JSON.stringify(cleanup));
    const after = await snapshot('retention-probe-after',probeAdmin,retentionProbeSnapshots);
    assert.ok(after.applicationBytes < before.applicationBytes);
    retentionProbe = { trains:1, cycles:1, ingest, cleanup, reclaimedBytes:before.applicationBytes-after.applicationBytes };
    console.log('STORAGE_PROBE ' + JSON.stringify({trains:1,cycles:1,reclaimedBytes:retentionProbe.reclaimedBytes}));
  } finally { await probePool.end(); await probeAdmin.end(); }
  upgrade = await auditStorageUpgrade(admin,directory);
  complete = true;
} finally {
  try {
    const report = { workloadVersion, commit: process.env.GITHUB_SHA ?? null, complete, referenceCommit: baseline.sourceCommit,
      fixture: { days: 3, cyclesPerDay: cycles, trains: 12, trips: tripCount, stopsPerTrip },
      caveats: ['24 cycles per synthetic day, not full-day polling', 'physical allocated bytes include page overhead, no VACUUM FULL', 'no sealed-month canonical deletion', 'no production database used'],
      snapshots, days, retentionPlan, retentionProbe, retentionProbeSnapshots, retention, upgrade };
    await writeAuditReport('database-storage', report, [
      '## Database storage reference', '', 'Physical allocated bytes (heap, indexes, TOAST), exact row counts by table family in JSON.',
      '', '| Stage | Database bytes | Application bytes | Change | Vs reference |', '|---|---:|---:|---:|---:|',
      ...[...snapshots,...retentionProbeSnapshots].map(s => '| ' + [s.label,s.databaseBytes,s.applicationBytes,s.deltaBytes ?? '—',s.referenceDeltaPercent.toFixed(2)+'%'].join(' | ') + ' |'),
      '', 'Full workload retention planner: ' + JSON.stringify(retentionPlan), '', 'Separate retention probe: ' + retention.map(r => r.family + '/' + r.date + ': ' + r.status).join(', '),
      '', 'Upgrade contract: '+JSON.stringify(upgrade), '', 'Three partial synthetic days; no extrapolation to full-day storage. Existing retention gates unchanged. Complete: ' + complete,
    ].join('\n'));
  } finally { await pool.end(); await admin.end(); await rm(directory,{recursive:true,force:true}); }
}
