import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalizeJourneys, closeJourneys } from '@atodotren/canonical-journeys';
import { finalizeAnalytics, DEFAULT_AGGREGATE_ALGORITHM_VERSION } from '@atodotren/worker/analytics';
import { prepareDatabase, workerPool, importFixture, prepareFeeds, runAuditIngest, shiftDate, writeAuditReport,
  workloadVersion, cycles, tripCount, stopsPerTrip } from '../tests/helpers/resource-audit-workload.mjs';

const directory = await mkdtemp(join(tmpdir(), 'atodotren-storage-'));
const snapshots = [];
const retention = [];
const days = [];
const admin = await prepareDatabase();
const pool = workerPool();
let complete = false;

// Only physical leaf tables, not partitioned parents; TOAST includes its own
// index. Exact row counts are taken separately, outside worker measurements.
async function snapshot(label) {
  const result = await admin.query(`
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
    entry.rows = Number((await admin.query('SELECT count(*)::text AS rows FROM ' + quoted)).rows[0].rows);
  }
  const databaseBytes = Number((await admin.query('SELECT pg_database_size(current_database())::text AS bytes')).rows[0].bytes);
  const applicationBytes = relations.reduce((sum, r) => sum + r.total, 0);
  const previous = snapshots.at(-1);
  const schemas = {};
  for (const r of relations) schemas[r.schema] = (schemas[r.schema] ?? 0) + r.total;
  const stage = { label, databaseBytes, applicationBytes, deltaBytes: previous ? applicationBytes - previous.applicationBytes : null, schemas, families, relations };
  snapshots.push(stage);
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

  // Test existing authorization/checksum gates only in the disposable database.
  // Expire the raw partitions, not the unsealed canonical month; never fake
  // finalization or bypass blockers. Measure physical space before and after.
  const asOf = new Date(shiftDate(date, 8) + 'T12:00:00Z');
  const algorithm = DEFAULT_AGGREGATE_ALGORITHM_VERSION;
  const targets = (await pool.query(`
    SELECT family, target_date::text AS date, blockers, source_rows::text AS rows
    FROM operations.retention_candidates($1,$2)
    WHERE expired AND family IN ('filtered_payload','stop_evidence') AND source_rows > 0
    ORDER BY target_date,family`, [asOf, algorithm])).rows;
  assert.equal(targets.length, 6, 'Expected six populated expired raw partitions');
  for (const target of targets) {
    const blockers = target.blockers.filter((b) => b !== 'authorization_missing');
    if (blockers.length > 0) {
      retention.push({ ...target, status: 'blocked' });
      console.log('STORAGE_RETENTION ' + JSON.stringify(retention.at(-1)));
      continue;
    }
    await pool.query('SELECT operations.authorize_retention_partition($1,$2,$3,$4)', [target.family,target.date,asOf,algorithm]);
    const dropped = (await pool.query('SELECT operations.drop_retention_partition($1,$2,$3,$4) AS report', [target.family,target.date,asOf,algorithm])).rows[0].report;
    assert.equal(dropped.status, 'dropped');
    retention.push({ ...target, status: 'dropped', report: dropped });
    console.log('STORAGE_RETENTION ' + JSON.stringify(retention.at(-1)));
  }
  assert.ok(retention.some((r) => r.status === 'dropped'), 'Retention must actually exercise a drop');
  const cleanup = (await pool.query('SELECT * FROM operations.cleanup_live_vehicle_state($1,7200,true)', [asOf])).rows[0];
  console.log('STORAGE_LIVE_CLEANUP ' + JSON.stringify(cleanup));
  await snapshot('raw-retention-applied');
  await importFixture(pool, directory, '-v2');
  await snapshot('static-version-2');
  complete = true;
} finally {
  try {
    const report = { workloadVersion, commit: process.env.GITHUB_SHA ?? null, complete,
      fixture: { days: 3, cyclesPerDay: cycles, trains: 12, trips: tripCount, stopsPerTrip },
      caveats: ['24 cycles per synthetic day, not full-day polling', 'physical allocated bytes include page overhead, no VACUUM FULL', 'no sealed-month canonical deletion', 'no production database used'],
      snapshots, days, retention };
    await writeAuditReport('database-storage', report, [
      '## Database storage reference', '', 'Physical allocated bytes (heap, indexes, TOAST), exact row counts by table family in JSON.',
      '', '| Stage | Database bytes | Application bytes | Change |', '|---|---:|---:|---:|',
      ...snapshots.map(s => '| ' + [s.label,s.databaseBytes,s.applicationBytes,s.deltaBytes ?? '—'].join(' | ') + ' |'),
      '', 'Retention: ' + retention.map(r => r.family + '/' + r.date + ': ' + r.status).join(', '),
      '', 'Three partial synthetic days; no extrapolation to full-day storage. Existing retention gates unchanged. Complete: ' + complete,
    ].join('\n'));
  } finally { await pool.end(); await admin.end(); await rm(directory,{recursive:true,force:true}); }
}
