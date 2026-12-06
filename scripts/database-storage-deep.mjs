import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { URL } from 'node:url';
import { performance } from 'node:perf_hooks';
import { Pool } from 'pg';
import { canonicalizeJourneys, closeJourneys } from '@atodotren/canonical-journeys';
import { DEFAULT_AGGREGATE_ALGORITHM_VERSION as algorithm } from '@atodotren/worker/analytics';
import { prepareDatabase, localAuditUrl, workerPool, importFixture, prepareFeeds, runAuditIngest,
  shiftDate, writeAuditReport, tripCount, stopsPerTrip } from '../tests/helpers/resource-audit-workload.mjs';

// Fixed 30-day calendar month in the fixture's published timetable range.
// Only the two wall-clock partition creation guards receive a test clock.
// All checksums, canonicalization, finalization, sealing, and deletion gates
// remain the production implementations. Never run against a remote database.
const baseline = JSON.parse(await readFile(new URL('../tests/fixtures/database-storage-deep-baseline.json',import.meta.url),'utf8'));
assert.equal(baseline.workloadVersion,1);
const month = '2026-11-01';
const end = '2026-12-01';
const directory = await mkdtemp(join(tmpdir(), 'atodotren-deep-storage-'));
const admin = await prepareDatabase();
const pool = workerPool();
const snapshots = [];
const days = [];
const plans = [];
const retention = [];
let profile = null;
let sealed = null;
let complete = false;

async function installFixtureClock() {
  for (const name of ['ingest.ensure_realtime_partitions(date)', 'core.ensure_journey_partitions(date)']) {
    const { rows } = await admin.query('SELECT pg_get_functiondef($1::regprocedure) AS definition', [name]);
    const definition = rows[0].definition;
    assert.equal((definition.match(/\bcurrent_date\b/gi) ?? []).length, 2, 'Unexpected partition clock contract: ' + name);
    await admin.query(definition.replace(/\bcurrent_date\b/gi,
      "COALESCE(NULLIF(current_setting('atodotren.audit_today', true), '')::date, CURRENT_DATE)"));
  }
}

async function snapshot(label) {
  const { rows } = await admin.query(`
    SELECT n.nspname AS schema, root.relname AS family,
      sum(pg_relation_size(c.oid))::text AS heap,
      sum(pg_indexes_size(c.oid))::text AS indexes,
      sum(CASE WHEN c.reltoastrelid = 0 THEN 0 ELSE pg_total_relation_size(c.reltoastrelid) END)::text AS toast,
      sum(pg_total_relation_size(c.oid))::text AS total
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    JOIN pg_class root ON root.oid=COALESCE(pg_partition_root(c.oid),c.oid::regclass)
    WHERE c.relkind='r' AND n.nspname IN ('gtfs_static','core','ingest','analytics','operations')
    GROUP BY n.nspname,root.relname ORDER BY sum(pg_total_relation_size(c.oid)) DESC`);
  const families = rows.map(r => ({ family:r.schema+'.'+r.family,heap:Number(r.heap),indexes:Number(r.indexes),toast:Number(r.toast),total:Number(r.total) }));
  const dbBytes = Number((await admin.query('SELECT pg_database_size(current_database())::text AS bytes')).rows[0].bytes);
  const counts = (await admin.query(`SELECT
    (SELECT count(*)::int FROM analytics.daily_schedule_contribution) AS contributions,
    (SELECT count(*)::int FROM core.journey) AS journeys,
    (SELECT count(*)::int FROM core.journey_stop) AS stops,
    (SELECT count(*)::int FROM analytics.monthly_schedule_classification) AS classified`)).rows[0];
  const result = {label,dbBytes,applicationBytes:families.reduce((sum,r)=>sum+r.total,0),counts,families};
  snapshots.push(result);
  console.log('DEEP_STORAGE '+JSON.stringify({...result,families:families.slice(0,8)}));
  return result;
}

async function contributionProfile() {
  const summary = (await admin.query(`
    SELECT count(*)::int AS rows, avg(pg_column_size(t))::float8 AS avg_row_bytes,
      avg(pg_column_size(delay_histogram))::float8 AS avg_histogram_bytes,
      sum(pg_column_size(delay_histogram))::text AS histogram_bytes,
      count(*) FILTER (WHERE valid_delay_observations=0)::int AS empty_histograms,
      count(*) FILTER (WHERE valid_delay_observations=0)::int AS no_observations,
      avg(pg_column_size(delay_histogram)) FILTER (WHERE valid_delay_observations=0)::float8 AS empty_avg_bytes,
      count(DISTINCT (family,network_id,feed_version_id,service_pattern_id,line_id,branch_id,direction,station_id,segment_id,scheduled_seconds))::int AS distinct_schedule_keys
    FROM analytics.daily_schedule_contribution_storage t`)).rows[0];
  const columns = (await admin.query(`
    SELECT attname AS name, format_type(atttypid,atttypmod) AS type
    FROM pg_attribute WHERE attrelid='analytics.daily_schedule_contribution_storage'::regclass
      AND attnum>0 AND NOT attisdropped ORDER BY attnum`)).rows;
  // Measure column datum widths in a single scan; these do not add exactly to
  // physical relation bytes (tuple alignment, null bitmap, page/index overhead).
  const expressions = columns.map((c,i) => 'avg(pg_column_size("'+c.name.replaceAll('"','""')+'"))::float8 AS c'+i);
  const widths = (await admin.query('SELECT '+expressions.join(',')+' FROM analytics.daily_schedule_contribution_storage')).rows[0];
  const indexes = (await admin.query(`
    SELECT indexrelname AS name, pg_relation_size(indexrelid)::text AS bytes,
      idx_scan::text AS scans, pg_get_indexdef(indexrelid) AS definition
    FROM pg_stat_user_indexes WHERE relid IN (
      SELECT relid FROM pg_partition_tree('analytics.daily_schedule_contribution_storage') WHERE isleaf
    ) OR relid='analytics.daily_schedule_contribution_storage'::regclass
    ORDER BY pg_relation_size(indexrelid) DESC`)).rows;
  const result = {summary,columns:columns.map((c,i)=>({...c,averageBytes:widths['c'+i]})),indexes};
  console.log('DEEP_PROFILE '+JSON.stringify(result));
  return result;
}

function planSummary(plan) {
  const nodes=[];
  function walk(node) {
    nodes.push({type:node['Node Type'],relation:node['Relation Name'],index:node['Index Name'],
      rows:node['Actual Rows'],loops:node['Actual Loops'],timeMs:node['Actual Total Time'],
      sharedHits:node['Shared Hit Blocks'],sharedReads:node['Shared Read Blocks'],
      tempRead:node['Temp Read Blocks'],tempWritten:node['Temp Written Blocks']});
    for (const child of node.Plans??[]) walk(child);
  }
  walk(plan.Plan);
  return {executionMs:plan['Execution Time'],planningMs:plan['Planning Time'],
    nodes:nodes.sort((a,b)=>(b.timeMs??0)*(b.loops??1)-(a.timeMs??0)*(a.loops??1)).slice(0,12)};
}

async function explain(label, query, values, timeoutMs=15000) {
  const started=performance.now();
  let result;
  await admin.query('BEGIN');
  try {
    await admin.query("SET LOCAL track_functions = 'all'");
    await admin.query("SELECT set_config('statement_timeout',$1,true)", [String(timeoutMs)]);
    const response=await admin.query('EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) '+query,values);
    const plan=response.rows[0]['QUERY PLAN'][0];
    const functions=(await admin.query(`
      SELECT schemaname,funcname,calls::text,total_time,self_time FROM pg_stat_xact_user_functions
      WHERE calls>0 ORDER BY total_time DESC LIMIT 20`)).rows;
    result={label,status:'completed',durationMs:Math.round(performance.now()-started),summary:planSummary(plan),functions,plan};
    await admin.query('COMMIT');
  } catch(error) {
    await admin.query('ROLLBACK');
    if(error.code!=='57014') throw error;
    result={label,status:'timeout',timeoutMs,durationMs:Math.round(performance.now()-started),code:error.code};
  }
  plans.push(result);
  const {plan: ignored,...summary}=result;
  void ignored;
  console.log('DEEP_PLAN '+JSON.stringify(summary));
  return result;
}

async function probeRetention(dayCount, date) {
  const asOf=new Date('2027-01-15T12:00:00Z');
  await explain('retention-full-'+dayCount,
    'SELECT * FROM operations.retention_candidates($1::timestamptz,$2::text) WHERE expired',[asOf,algorithm]);
  if(dayCount!==7) return;
  const checksum=(await admin.query("SELECT prosrc FROM pg_proc WHERE oid='analytics.canonical_source_checksum(date)'::regprocedure")).rows[0].prosrc;
  await explain('canonical-checksum-body',checksum.replace(/\btarget_date\b/g,'$1::date'),[date]);
  // Evaluate the legacy per-evidence predicate for comparison, even after
  // production has eliminated the repeated checksum.
  await explain('legacy-watermark-exists-one-partition',`
    SELECT EXISTS (
      SELECT 1 FROM ingest.stop_evidence AS evidence
      LEFT JOIN core.journey AS journey
        ON journey.service_date=evidence.service_date AND journey.feed_version_id=evidence.feed_version_id
       AND journey.source_trip_id=evidence.source_trip_id AND journey.start_time IS NOT DISTINCT FROM evidence.start_time
      LEFT JOIN operations.service_day_finalization AS finalization
        ON finalization.service_date=evidence.service_date AND finalization.aggregate_algorithm_version=$2
       AND finalization.status='verified'
      WHERE evidence.captured_at >= $1::date AND evidence.captured_at < ($1::date+1)
        AND (journey.finalized_at IS NULL OR journey.last_evidence_at IS NULL
          OR journey.last_evidence_at < evidence.captured_at OR finalization.service_date IS NULL
          OR finalization.source_checksum IS DISTINCT FROM analytics.canonical_source_checksum(evidence.service_date))
    )`,[date,algorithm]);
  // One fixed number of real checksum evaluations, independent from the
  // optimizer's short-circuit choices, demonstrates per-row cost.
  await explain('checksum-per-evidence-row',
    'SELECT analytics.canonical_source_checksum(service_date) FROM ingest.stop_evidence WHERE captured_at >= $1::date AND captured_at < ($1::date+1) LIMIT 12',[date]);
}

try {
  await installFixtureClock();
  await importFixture(pool,directory);
  await snapshot('static');
  for(let day=0;day<30;day+=1) {
    const date=shiftDate(month,day);
    const nextMorning=new Date(shiftDate(date,1)+'T04:00:00Z');
    const daily=new Pool({connectionString:localAuditUrl('TEST_WORKER_DATABASE_URL'),ssl:false,max:2,
      statement_timeout:120000,options:'-c atodotren.audit_today='+date});
    const started=performance.now();
    try {
      const ingest=await runAuditIngest({pool:daily,directory,label:'month-'+day,
        workload:prepareFeeds({date,scenario:'running',trains:12,count:1})});
      const canonical=await canonicalizeJourneys({pool:daily,serviceDate:date,limit:100});
      assert.deepEqual(canonical.errors,{});
      const closed=await closeJourneys({pool:daily,serviceDate:date,now:nextMorning,limit:100});
      assert.deepEqual(closed.errors,{});
      // Exact per-day SQL sequence from finalizeAnalytics, without its
      // automatic month selection before the simulated sealing date.
      await daily.query('SELECT operations.materialize_expected_service_day($1,$2,$3,7200)',[date,algorithm,nextMorning]);
      await daily.query('SELECT analytics.recompute_daily($1,$2)',[date,algorithm]);
      await daily.query('SELECT operations.summarize_operations_date($1)',[date]);
      const finalized=(await daily.query('SELECT operations.finalize_service_day($1,$2,$3,7200) AS report',[date,algorithm,nextMorning])).rows[0].report;
      assert.equal(finalized.status,'verified',JSON.stringify(finalized));
      const result={date,elapsedMs:Math.round(performance.now()-started),evidenceInserted:ingest.evidenceInserted,status:finalized.status};
      days.push(result);
      console.log('DEEP_DAY '+JSON.stringify(result));
    } finally {await daily.end();}
    if([0,6,29].includes(day)) {
      await snapshot('day-'+(day+1));
      if(day===6) await probeRetention(7,date);
    }
  }
  await admin.query('ANALYZE analytics.daily_schedule_contribution_storage');
  profile=await contributionProfile();
  await probeRetention(30,shiftDate(month,29));
  const sealStarted=performance.now();
  sealed=(await admin.query('SELECT operations.seal_month($1,$2,$3,48) AS report',[month,algorithm,new Date('2026-12-04T12:00:00Z')])).rows[0].report;
  sealed={...sealed,durationMs:Math.round(performance.now()-sealStarted)};
  console.log('DEEP_SEAL '+JSON.stringify(sealed));
  assert.equal(sealed.status,'sealed',JSON.stringify(sealed));
  assert.equal(sealed.monthlyRows,baseline.seal.monthlyRows,'Legacy monthly read contract row count');
  assert.equal(sealed.contributionRows,baseline.seal.contributionRows);
  assert.equal(sealed.checksum,baseline.seal.checksum,'Monthly read views must reproduce the pre-optimization seal checksum');
  const deduplicated=(await admin.query(`
    SELECT (SELECT count(*)::int FROM analytics.monthly_stop_schedule_legacy) AS stop,
      (SELECT count(*)::int FROM analytics.monthly_segment_schedule_legacy) AS segment,
      (SELECT count(*)::int FROM analytics.monthly_journey_schedule_legacy) AS journey,
      (SELECT count(*)::int FROM analytics.monthly_schedule_legacy_scope) AS scopes
  `)).rows[0];
  assert.deepEqual(deduplicated,{stop:0,segment:0,journey:0,scopes:0});
  console.log('DEEP_DEDUP '+JSON.stringify(deduplicated));
  const after=await snapshot('sealed');
  assert.equal(after.counts.contributions,0);
  assert.ok(after.counts.classified>0);
  const contributionFamily = after.families.find(f=>f.family==='analytics.daily_schedule_contribution_storage');
  assert.ok(contributionFamily && contributionFamily.total < 1024*1024, 'Sealed empty contribution partition must reclaim allocated storage');
  console.log('DEEP_PARTITION_RECLAIM '+JSON.stringify(contributionFamily));
  // Distinguish logical deletion from physical space reclaimed. These are
  // explicitly test-only maintenance operations, not proposed production DDL.
  await admin.query('VACUUM (ANALYZE) analytics.daily_schedule_contribution_storage');
  await snapshot('sealed-vacuum');
  await admin.query('VACUUM (FULL, ANALYZE) analytics.daily_schedule_contribution_storage');
  await snapshot('sealed-vacuum-full');

  // Do not bypass retention checks. A timeout is a finding, not success.
  const asOf=new Date('2027-01-15T12:00:00Z');
  await explain('retention-after-seal','SELECT * FROM operations.retention_candidates($1::timestamptz,$2::text) WHERE expired',[asOf,algorithm]);
  for(const family of ['filtered_payload','canonical_detail']) {
    const client=await pool.connect();
    const started=performance.now();
    let result;
    try {
      await client.query("SET statement_timeout = '15s'");
      await client.query('SELECT operations.authorize_retention_partition($1,$2,$3,$4)',[family,month,asOf,algorithm]);
      const dropped=(await client.query('SELECT operations.drop_retention_partition($1,$2,$3,$4) AS report',[family,month,asOf,algorithm])).rows[0].report;
      assert.equal(dropped.status,'dropped');
      result={family,status:'dropped',report:dropped,durationMs:Math.round(performance.now()-started)};
    } catch(error) {
      if(error.code!=='57014' && error.code!=='P0001') throw error;
      result={family,status:error.code==='57014'?'timeout':'blocked',code:error.code,message:error.message,durationMs:Math.round(performance.now()-started)};
    } finally {await client.query('RESET statement_timeout');client.release();}
    retention.push(result);
    console.log('DEEP_RETENTION '+JSON.stringify(result));
  }
  await snapshot('retention-attempted');
  complete=true;
} finally {
  try {
    const report={workloadVersion:1,commit:process.env.GITHUB_SHA??null,complete,month,end,
      referenceCommit:baseline.sourceCommit,fixture:{days:30,trains:12,cyclesPerDay:1,trips:tripCount,stopsPerTrip,partitionClock:'test-only simulated current_date in creation guards'},
      snapshots,days,profile,plans,sealed,retention};
    await writeAuditReport('database-storage-deep',report,[
      '## Deep database storage study','', '30 full timetable days, only one realtime cycle per day; no production database.',
      '', '| Stage | Database bytes | Application bytes | Contributions | Journeys |',
      '|---|---:|---:|---:|---:|',
      ...snapshots.map(s=>'| '+[s.label,s.dbBytes,s.applicationBytes,s.counts.contributions,s.counts.journeys].join(' | ')+' |'),
      '', '### Retention plans',
      ...plans.map(p=>'- '+p.label+': '+p.status+' ('+p.durationMs+' ms)'),
      '', 'Month seal: '+JSON.stringify(sealed),'', 'Retention attempts: '+JSON.stringify(retention),
      '', 'Full JSON includes column widths, indexes, plans, buffers, function counters and diagnostics. Complete: '+complete,
    ].join('\n'));
  } finally {await pool.end();await admin.end();await rm(directory,{recursive:true,force:true});}
}
