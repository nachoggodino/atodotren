import assert from 'node:assert/strict';
import { Pool } from 'pg';
import { performance } from 'node:perf_hooks';
import { spawn } from 'node:child_process';
import { fileURLToPath, URL } from 'node:url';
import { auditEvidenceVersion } from './canonical-version-study.mjs';
import { createBoundedReplayStudy, growReplayHistory } from './canonical-bounded-replay.mjs';
import { CanonicalCheckpointCache, canonicalizeJourneys } from '@atodotren/canonical-journeys';
import { prepareFeeds, runAuditIngest, shiftDate } from './resource-audit-workload.mjs';
import { createPostgresMeter, difference } from './postgres-meter.mjs';
import { cycleMs } from './database-transfer-workload.mjs';

// Production reducer and selective writer; historical per-stop SQL is
// retained only here as the comparison oracle.
const scope = `feed_version_id=$1 AND source_trip_id=$2 AND service_date=$3::date
  AND start_time IS NOT DISTINCT FROM $4`;
const cursor = '(captured_at,id) <= ($5::timestamptz,$6::bigint)';
const fingerprint = filter => `encode(sha256(convert_to(coalesce(string_agg(
  to_jsonb(e)::text, E'\\n' ORDER BY captured_at,id) ${filter},''),'UTF8')),'hex')`;
const fullDigest = `SELECT count(*)::int AS n,${fingerprint('')} AS digest
  FROM ingest.stop_evidence e WHERE ${scope}`;
const prefixDigest = `SELECT count(*) FILTER (WHERE ${cursor})::int AS prefix_n,
  ${fingerprint('FILTER (WHERE '+cursor+')')} AS prefix_digest,
  count(*)::int AS n,${fingerprint('')} AS digest
  FROM ingest.stop_evidence e WHERE ${scope}`;

const fields = [
  ['stop_sequence','integer'],['renfe_arrival_at','timestamptz'],
  ['renfe_arrival_delay_seconds','integer'],['derived_delay_seconds','integer'],
  ['delay_discrepancy_seconds','integer'],['first_stopped_presence_at','timestamptz'],
  ['selected_delay_seconds','integer'],['selected_delay_source','text'],['evidence_status','text'],
  ['evidence_first_captured_at','timestamptz'],['evidence_selected_captured_at','timestamptz'],
  ['evidence_selected_source_at','timestamptz'],['evidence_selected_idempotency_key','text'],
  ['stop_relationship','text'],['canonical_algorithm_version','text'],['repair_version','integer'],
  ['matching_method','text'],['matching_version','text'],
];
// Historical per-stop reference, taken from the pre-optimization service.
const legacyUpdate = `
        UPDATE core.journey_stop SET renfe_arrival_at = $4, renfe_arrival_delay_seconds = $5,
          derived_delay_seconds = $6, delay_discrepancy_seconds = $7,
          first_stopped_presence_at = COALESCE(first_stopped_presence_at, $8),
          selected_delay_seconds = $9, selected_delay_source = $10, evidence_status = $11,
          evidence_first_captured_at = $12, evidence_selected_captured_at = $13,
          evidence_selected_source_at = $14, evidence_selected_idempotency_key = $15,
          stop_relationship = $16, canonical_algorithm_version = $17,
          matching_method = $19, matching_version = $20,
          repair_version = GREATEST(repair_version, $18),
          repaired_at = CASE WHEN $18::integer > 0 THEN COALESCE(repaired_at, clock_timestamp()) ELSE repaired_at END,
          updated_at = clock_timestamp()
        WHERE service_date = $1::date AND journey_id = $2 AND stop_sequence = $3
      `;

function group(sql) {
  if (/FROM ingest\.stop_evidence/.test(sql)) return 'evidence';
  if (/UPDATE core\.journey_stop/.test(sql)) return 'stop-write';
  if (/INSERT INTO core\.journey_stop/.test(sql)) return 'materialize';
  if (/FROM core\.journey_stop/.test(sql)) return 'stop-read';
  if (/FROM gtfs_static\.trip AS trip/.test(sql)) return 'static';
  return 'other';
}

async function makeVariant(workerUrl,name) {
  const meter=await createPostgresMeter(workerUrl);
  const pool=new Pool({connectionString:meter.url,ssl:false,max:2,statement_timeout:60000});
  const checkpoints=new Map();
  let stats;
  const product=name==='product-checkpoint-selective-batch';
  const productCache=product?new CanonicalCheckpointCache():undefined;
  const cached=name.includes('checkpoint')&&!product;
  const batched=name.includes('batch');
  const selective=name.includes('selective');
  let active;
  const query=async (client,sql,params,category=group(sql))=>{
    const before=meter.snapshot();
    const started=performance.now();
    const result=await client.query(sql,params);
    const delta=difference(meter.snapshot(),before);
    const current=stats.groups[category]??={calls:0,sentBytes:0,receivedBytes:0,dataRows:0,wallMs:0};
    current.calls++;
    for(const k of ['sentBytes','receivedBytes','dataRows'])current[k]+=delta[k];
    current.wallMs+=performance.now()-started;
    return result;
  };
  const proxy={
    query:(sql,params)=>query(active,sql,params),
    async connect(){
      // All variants start from the same committed state. Map the real
      // per-journey transaction boundaries to savepoints inside an outer
      // disposable transaction. No concurrency claim is made by this probe.
      const client=active;
      let stagedCheckpoint=null;
      return {
        async query(sql,params){
          if(sql.includes('UPDATE core.journey_stop AS s SET')&&sql.includes('jsonb_to_recordset')){
            const [date,journey,payload]=params;
            const values=JSON.parse(payload);
            if(!batched){
              let rows=0;
              for(const value of values){
                const result=await query(client,legacyUpdate,[date,journey,...fields.map(([n])=>value[n])],'stop-write');
                rows+=result.rowCount;
              }
              stats.stopRowsWritten+=rows;
              return {rowCount:rows,rows:[]};
            }
            // Selective variants exercise the exact production SQL. The
            // nonselective batch is a diagnostic without its final guard.
            const statement=selective?sql:sql.slice(0,sql.indexOf('AND (v.repair_version > 0 OR ROW('));
            const result=await query(client,statement,params,'stop-write');
            stats.stopRowsWritten+=result.rowCount;
            assert.ok(selective?result.rowCount<=values.length:result.rowCount===values.length);
            return result;
          }
          if(sql==='ROLLBACK'){
            stagedCheckpoint=null;
            await query(client,'ROLLBACK TO SAVEPOINT canonical_key',undefined);
            return query(client,'RELEASE SAVEPOINT canonical_key',undefined);
          }
          if(sql.startsWith('BEGIN'))return query(client,'SAVEPOINT canonical_key',undefined);
          if(sql==='COMMIT'){
            const result=await query(client,'RELEASE SAVEPOINT canonical_key',undefined);
            if(stagedCheckpoint){
              checkpoints.set(stagedCheckpoint.key,stagedCheckpoint.value);
              stagedCheckpoint=null;
            }
            return result;
          }
          if(cached&&/SELECT captured_at, ingest\.sha256_to_hex\(idempotency_key\)/.test(sql)&&sql.includes('FROM ingest.stop_evidence')){
            const key=JSON.stringify(params);
            const old=checkpoints.get(key);
            let digest,valid=false;
            if(old){
              digest=(await query(client,prefixDigest,[...params,...old.cursor],'checkpoint-validation')).rows[0];
              valid=digest.prefix_n===old.rows.length&&digest.prefix_digest===old.digest;
              if(!valid)stats.fallbacks++;
              else stats.hits++;
            }else{
              digest=(await query(client,fullDigest,params,'checkpoint-validation')).rows[0];
              stats.cold++;
            }
            const statement=sql.replace('SELECT captured_at,','SELECT captured_at, captured_at::text AS audit_cursor_at, id::text AS audit_cursor_id,')
              .replace('ORDER BY captured_at, id',valid?'AND NOT ('+cursor+') ORDER BY captured_at, id':'ORDER BY captured_at, id');
            const result=await query(client,statement,valid?[...params,...old.cursor]:params,'evidence');
            const last=result.rows.at(-1);
            const fresh=result.rows.map(row=>{const copy={...row};delete copy.audit_cursor_at;delete copy.audit_cursor_id;return copy;});
            const rows=valid?[...old.rows,...fresh]:fresh;
            assert.equal(rows.length,digest.n,'Validated prefix plus suffix must cover the snapshot');
            stats.evidenceRows+=fresh.length;
            if(rows.length)stagedCheckpoint={key,value:{rows,digest:digest.digest,cursor:last?[last.audit_cursor_at,last.audit_cursor_id]:old.cursor}};
            return {...result,rows,rowCount:rows.length};
          }
          const result=await query(client,sql,params);
          if(!cached&&/SELECT captured_at, ingest\.sha256_to_hex\(idempotency_key\)/.test(sql)&&sql.includes('FROM ingest.stop_evidence'))stats.evidenceRows+=result.rowCount;
          return result;
        },
        release(){},
      };
    },
  };
  return {
    name,
    async run(date,commit=false,rebuild=true){
      stats={groups:{},evidenceRows:0,hits:0,cold:0,fallbacks:0,stopRowsWritten:0};
      active=await pool.connect();
      try{
        await active.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
        const before=meter.snapshot(), cpu=process.cpuUsage(), start=performance.now();
        const report=await canonicalizeJourneys({pool:proxy,serviceDate:date,limit:100,rebuild,checkpointCache:productCache});
        const semanticReport={...report};delete semanticReport.durationMs;
        assert.deepEqual(report.errors,{},name+': canonicalizer errors');
        const usage=process.cpuUsage(cpu);
        const sample={...stats,...difference(meter.snapshot(),before),wallMs:performance.now()-start,
          cpuMs:(usage.user+usage.system)/1000,rss:process.memoryUsage().rss,
          cachedRows:[...checkpoints.values()].reduce((n,c)=>n+c.rows.length,0),productCache:productCache?.snapshot(),semanticReport};
        const snapshot=await canonicalSnapshot(active,date);
        const dirty=(await active.query("SELECT service_date::text,family,generation FROM analytics.dirty_scope WHERE service_date=$1 ORDER BY family",[date])).rows;
        await active.query(commit?'COMMIT':'ROLLBACK');
        return {sample,snapshot,dirty};
      }catch(error){
        await active.query('ROLLBACK');
        throw error;
      }finally{active.release();active=undefined;}
    },
    async close(){try{await pool.end();}finally{await meter.close();}},
  };
}

async function canonicalSnapshot(admin,date) {
  const {rows}=await admin.query(`SELECT 'journey' AS family,id::text AS key,
    to_jsonb(j)-'updated_at' AS value FROM core.journey j WHERE service_date=$1
    UNION ALL SELECT 'stop',journey_id::text||':'||stop_sequence,
    to_jsonb(s)-'updated_at' FROM core.journey_stop s WHERE service_date=$1
    ORDER BY family,key`,[date]);
  return rows;
}

// Insert a genuinely out-of-order row in the disposable DB. It does not go
// through the ingest dedup state: this deliberately models delayed persistence
// and is not a claim that the current key discovery handles a late-only write.
async function insertLateEvidence(admin,date,tag,offset) {
  const {rows}=await admin.query(`SELECT attname FROM pg_attribute
    WHERE attrelid='ingest.stop_evidence'::regclass AND attnum>0 AND NOT attisdropped AND attname<>'id'
    ORDER BY attnum`);
  const names=rows.map(r=>r.attname);
  const select=names.map(n=>{
    if(n==='captured_at')return "captured_at + make_interval(secs=>$3::integer)";
    if(n==='idempotency_key'||n==='evidence_checksum')return "sha256(convert_to(encode("+n+",'hex')||$2,'UTF8'))";
    if(n==='renfe_arrival_delay')return 'coalesce(renfe_arrival_delay,0)+600';
    return n;
  });
  const result=await admin.query('INSERT INTO ingest.stop_evidence ('+names.join(',')+') SELECT '+select.join(',')+
    " FROM ingest.stop_evidence WHERE service_date=$1 AND evidence_classification='reported_prediction' ORDER BY captured_at,id LIMIT 1",
    [date,tag,offset]);
  assert.equal(result.rowCount,1);
}

async function insertStatusEvidence(admin,date,classification,offset) {
  const {rows}=await admin.query(`SELECT attname FROM pg_attribute
    WHERE attrelid='ingest.stop_evidence'::regclass AND attnum>0 AND NOT attisdropped AND attname<>'id'
    ORDER BY attnum`);
  const names=rows.map(r=>r.attname);
  const cancellation=classification==='trip_cancellation';
  const select=names.map(n=>{
    if(n==='captured_at')return 'captured_at+make_interval(secs=>$3::integer)';
    if(n==='source_timestamp')return 'source_timestamp+$3::integer';
    if(['idempotency_key','evidence_key','evidence_checksum'].includes(n))return "sha256(convert_to(encode("+n+",'hex')||$2,'UTF8'))";
    if(n==='evidence_classification')return '$2::ingest.evidence_classification';
    if(n==='trip_relationship')return cancellation?"'CANCELED'":"trip_relationship";
    if(n==='stop_relationship')return cancellation?"'SCHEDULED'":"'SKIPPED'";
    if(['renfe_arrival_time','renfe_arrival_delay'].includes(n))return 'NULL';
    if(cancellation&&['stop_id','station_id','stop_sequence'].includes(n))return 'NULL';
    return n;
  });
  const result=await admin.query('INSERT INTO ingest.stop_evidence ('+names.join(',')+') SELECT '+select.join(',')+
    " FROM ingest.stop_evidence WHERE service_date=$1 AND source_trip_id='10TRIP-METER-0320' AND evidence_classification='reported_prediction' ORDER BY captured_at DESC,id DESC LIMIT 1",
    [date,classification,offset]);
  assert.equal(result.rowCount,1);
}

async function isolatedMemoryStudy({admin,workerUrl,directory,date,seed}){
  const trains=120,perTrain=300;
  const workload=prepareFeeds({date,scenario:'running',trains,count:4});
  await runAuditIngest({pool:seed,directory,label:'canonical-memory',workload});
  const initial=await canonicalizeJourneys({pool:seed,serviceDate:date,limit:500});
  assert.deepEqual(initial.errors,{});
  assert.equal(initial.journeysCreated,trains);
  const added=await growReplayHistory(admin,date,trains,perTrain);
  const run=mode=>new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,['--expose-gc','--max-old-space-size=64',
      fileURLToPath(new URL('./canonical-bounded-memory.mjs',import.meta.url)),mode],{
      env:{...process.env,CANONICAL_MEMORY_URL:workerUrl,CANONICAL_MEMORY_DATE:date},
      stdio:['ignore','pipe','pipe'],
    });
    let stdout='',stderr='';
    child.stdout.on('data',s=>{stdout+=s.toString();});
    child.stderr.on('data',s=>{stderr+=s.toString();});
    child.on('error',reject);
    child.on('close',code=>{
      if(code!==0){reject(new Error('Memory probe '+mode+' exited '+code+' '+stderr.slice(-4000)));return;}
      try{
        const line=stdout.split('\n').find(s=>s.startsWith('CANONICAL_MEMORY_RESULT '));
        resolve(JSON.parse(line.slice('CANONICAL_MEMORY_RESULT '.length)));
      }catch(error){reject(error);}
    });
  });
  const full=await run('full'),bounded=await run('bounded');
  assert.equal(full.rounds[0].rowsFetched,bounded.rounds[0].rowsFetched);
  for(let i=0;i<full.rounds.length;i++){
    assert.deepEqual(bounded.rounds[i].fingerprint,full.rounds[i].fingerprint);
    assert.deepEqual(bounded.rounds[i].semanticReport,full.rounds[i].semanticReport);
  }
  assert.ok(bounded.rounds[1].rowsFetched<full.rounds[1].rowsFetched,'Real checkpoint must avoid warm evidence reads');
  assert.ok(bounded.rounds.every(r=>r.maxPageRows<=128&&r.peakCheckpointBytes<=1048576));
  const result={trains,added,heapLimitMiB:64,full,bounded,
    scope:'separate fresh Node processes; actual full and bounded canonicalizers including real writes; equal prestate via outer rollback; fingerprints outside memory measurement'};
  console.log('CANONICAL_MEMORY_STUDY '+JSON.stringify(result));
  return result;
}

// Exercise the actual 0037 triggers, not the experimental ledger. Run after
// the measured replay workloads, so this diagnostic cannot alter their inputs.
async function probeProductVersions(admin,date) {
  const url=new URL(process.env.TEST_ADMIN_DATABASE_URL??'');
  assert.ok(['127.0.0.1','localhost'].includes(url.hostname));
  assert.equal(url.pathname,'/atodotren_transfer');
  const pool=new Pool({connectionString:url.toString(),ssl:false,max:3,statement_timeout:15000});
  const reader=await pool.connect(),writer=await pool.connect(),second=await pool.connect();
  const scope='feed_version_id=$1 AND source_trip_id=$2 AND service_date=$3::date AND start_time IS NOT DISTINCT FROM $4';
  const key=(await admin.query("SELECT feed_version_id,source_trip_id,service_date::text,start_time FROM ingest.stop_evidence WHERE service_date=$1 AND evidence_classification='reported_prediction' ORDER BY captured_at,id LIMIT 1",[date])).rows[0];
  const args=[key.feed_version_id,key.source_trip_id,key.service_date,key.start_time];
  const version=async c=>(await c.query('SELECT version::text,prefix_version::text,last_capture::text,last_id::text FROM ingest.journey_evidence_version WHERE '+scope,args)).rows[0];
  const cursor=async c=>(await c.query('SELECT captured_at::text AS last_capture,id::text AS last_id FROM ingest.stop_evidence WHERE '+scope+' ORDER BY captured_at DESC,id DESC LIMIT 1',args)).rows[0];
  const count=async c=>Number((await c.query('SELECT count(*)::text AS n FROM ingest.stop_evidence WHERE '+scope,args)).rows[0].n);
  const names=(await admin.query("SELECT attname FROM pg_attribute WHERE attrelid='ingest.stop_evidence'::regclass AND attnum>0 AND NOT attisdropped AND attname<>'id' ORDER BY attnum")).rows.map(r=>r.attname);
  const fields=names.map(n=>n==='captured_at'?'$5::timestamptz':
    ['idempotency_key','evidence_checksum'].includes(n)?"sha256(convert_to(encode("+n+",'hex')||$6,'UTF8'))":n);
  const append=async(c,at,tag)=>{
    const result=await c.query('INSERT INTO ingest.stop_evidence ('+names.join(',')+') SELECT '+fields.join(',')+
      " FROM ingest.stop_evidence WHERE "+scope+" AND evidence_classification='reported_prediction' ORDER BY captured_at,id LIMIT 1 RETURNING id::text",
      [...args,at,tag]);
    assert.equal(result.rowCount,1);
    return result.rows[0].id;
  };
  const mutation=async(c,id)=>assert.equal((await c.query('UPDATE ingest.stop_evidence SET renfe_arrival_delay=coalesce(renfe_arrival_delay,0)+1 WHERE '+scope+' AND id=$5::bigint',[...args,id])).rowCount,1);
  try{
    const initial=await version(admin),initialCount=await count(admin);
    assert.ok(initial);
    const latest=await cursor(admin);
    assert.equal(initial.last_capture,latest.last_capture);
    assert.equal(initial.last_id,latest.last_id);
    const earlier=(await admin.query('SELECT captured_at::text AS at FROM ingest.stop_evidence WHERE '+scope+' ORDER BY captured_at,id LIMIT 1',args)).rows[0].at;
    assert.ok(new Date(earlier)<new Date(latest.last_capture));
    // Equal-timestamp append advances the exact tuple, without invalidating the prefix.
    await reader.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    assert.deepEqual(await version(reader),initial);
    await writer.query('BEGIN');
    const appendedId=await append(writer,latest.last_capture,'product-concurrent-append');
    await second.query('BEGIN');
    const latePending=append(second,earlier,'product-concurrent-late').then(id=>({id}),error=>({error}));
    await writer.query('COMMIT');
    const appended=await version(admin);
    assert.notEqual(appended.version,initial.version);
    assert.equal(appended.prefix_version,initial.prefix_version);
    assert.equal(appended.last_id,appendedId);
    assert.equal(await count(admin),initialCount+1);
    assert.deepEqual(await version(reader),initial);
    assert.equal(await count(reader),initialCount);
    await reader.query('COMMIT');
    const lateResult=await latePending;
    if(lateResult.error)throw lateResult.error;
    await second.query('COMMIT');
    const late=await version(admin);
    assert.notEqual(late.version,appended.version);
    assert.notEqual(late.prefix_version,appended.prefix_version);
    assert.equal(late.last_id,appended.last_id);
    assert.equal(late.last_capture,appended.last_capture);
    assert.equal(await count(admin),initialCount+2);
    // Rollback must undo the ledger and raw mutation together.
    await writer.query('BEGIN');
    await mutation(writer,lateResult.id);
    assert.notEqual((await version(writer)).prefix_version,late.prefix_version);
    assert.deepEqual(await version(admin),late);
    await writer.query('ROLLBACK');
    assert.deepEqual(await version(admin),late);
    await mutation(writer,lateResult.id);
    const changed=await version(admin);
    assert.notEqual(changed.version,late.version);
    assert.notEqual(changed.prefix_version,late.prefix_version);
    assert.equal((await writer.query('DELETE FROM ingest.stop_evidence WHERE '+scope+' AND id=$5::bigint',[...args,lateResult.id])).rowCount,1);
    const deleted=await version(admin);
    assert.notEqual(deleted.version,changed.version);
    assert.notEqual(deleted.prefix_version,changed.prefix_version);
    assert.equal(await count(admin),initialCount+1);
    assert.equal(deleted.last_id,(await cursor(admin)).last_id);
    return {snapshotAtomic:true,concurrentAppend:true,lateCommitInvalidates:true,exactCursor:true,rollbackMutation:true,committedMutation:true,deleteInvalidates:true};
  }finally{
    for(const client of [writer,second,reader]){
      try{await client.query('ROLLBACK');}finally{client.release();}
    }
    await pool.end();
  }
}

export async function auditCanonicalization({admin,workerUrl,directory,date}) {
  assert.equal((await admin.query('SELECT current_database() AS name')).rows[0].name,'atodotren_transfer');
  // Earlier scenarios own the UTC date and its previous date, plus the real
  // Madrid date for the web snapshot. Near midnight in Madrid that snapshot
  // is already tomorrow in UTC. Reserve UTC+2 through UTC+7, all within the
  // production partition creation window, for the six canonical workloads.
  const studyBaseDate=shiftDate(date,1);
  const testDate=shiftDate(studyBaseDate,1);
  const lastDate=shiftDate(studyBaseDate,6);
  const {rows:[occupied]}=await admin.query(`SELECT
    EXISTS (SELECT 1 FROM core.journey WHERE service_date BETWEEN $1::date AND $2::date) AS journeys,
    EXISTS (SELECT 1 FROM ingest.stop_evidence WHERE service_date BETWEEN $1::date AND $2::date) AS evidence`,
  [testDate,lastDate]);
  assert.deepEqual(occupied,{journeys:false,evidence:false},
    'Canonical fixture dates must be isolated from previously seeded transfer scenarios');
  const seed=new Pool({connectionString:workerUrl,ssl:false,max:2});
  const workload=prepareFeeds({date:testDate,scenario:'running',trains:12,count:24});
  const variants=[];
  const samples=[];
  const bounded=await createBoundedReplayStudy(admin,workerUrl,testDate);
  const runRound=async(label)=>{
    const b=await bounded.run(label);
    if(label==='late-capture'||label==='equal-capture')assert.ok(b.fallbacks>0);
    const before=await canonicalSnapshot(admin,testDate);
    const results={};
    const baseline=await variants[0].run(testDate);
    const expected=baseline.snapshot;
    assert.ok(expected.length>0);
    results.baseline=baseline.sample;
    assert.deepEqual(await canonicalSnapshot(admin,testDate),before,'Baseline rollback must restore the common starting state');
    const previous=new Map(before.filter(r=>r.family==='stop').map(r=>[r.key,JSON.stringify(r.value)]));
    const changedStops=expected.filter(r=>r.family==='stop'&&previous.get(r.key)!==JSON.stringify(r.value)).length;
    for(const variant of variants.slice(1)){
      const commit=variant===variants.at(-1);
      const measured=await variant.run(testDate,commit);
      const {sample,snapshot,dirty}=measured;
      assert.deepEqual(sample.semanticReport,baseline.sample.semanticReport,variant.name+': report differs');
      assert.deepEqual(snapshot,expected,variant.name+': canonical rows differ');
      // Batching changes the number of dirty-generation increments, not which
      // scopes are marked. The generation is an invalidation token.
      assert.deepEqual(dirty.map(r=>[r.service_date,r.family]),baseline.dirty.map(r=>[r.service_date,r.family]));
      assert.ok(dirty.every(r=>Number(r.generation)>0));
      if(variant.name.includes('selective')&&label!=='cancellation')assert.equal(sample.stopRowsWritten,changedStops);
      results[variant.name]=sample;
      assert.deepEqual(await canonicalSnapshot(admin,testDate),commit?expected:before,variant.name+': transaction isolation');
    }
    const row={label,changedStops,stopRows:expected.filter(r=>r.family==='stop').length,results};
    samples.push(row);
    console.log('CANONICAL_EXPERIMENT '+JSON.stringify(row));
  };
  try{
    // One warm-up batch creates the same 12 journeys and immutable presence
    // before comparing alternate replay implementations against existing rows.
    const ingestBatch=async(start,count)=>runAuditIngest({pool:seed,directory,label:'canonical-'+start,
      workload:{...workload,start:workload.start+start*cycleMs,feeds:workload.feeds.slice(start,start+count),count}});
    await ingestBatch(0,4);
    const initial=await canonicalizeJourneys({pool:seed,serviceDate:testDate,limit:100});
    assert.deepEqual(initial.errors,{});
    assert.equal(initial.journeysCreated,12);
    for(const name of ['baseline','checkpoint','batch','checkpoint-batch','selective-batch','checkpoint-selective-batch','product-checkpoint-selective-batch'])variants.push(await makeVariant(workerUrl,name));
    await runRound('warm-up');
    for(let start=4;start<24;start+=4){
      await ingestBatch(start,4);
      await runRound('cycle-'+(start+4));
      if(start===12){
        await insertLateEvidence(admin,testDate,'older-capture',-1);
        const discovered=await variants.at(-1).run(testDate,false,false);
        assert.equal(discovered.sample.semanticReport.journeysUpdated,1,'Late-only evidence must be discovered without forced replay');
        await runRound('late-capture');
        assert.ok(samples.at(-1).results.checkpoint.fallbacks>0,'Older captured row must invalidate checkpoint');
        await insertLateEvidence(admin,testDate,'equal-capture',0);
        await runRound('equal-capture');
        assert.ok(samples.at(-1).results.checkpoint.fallbacks>0,'Equal historical capture must invalidate checkpoint');
      }
    }
    await insertStatusEvidence(admin,testDate,'stop_skipped',30);
    await runRound('skipped-stop');
    await insertStatusEvidence(admin,testDate,'trip_cancellation',60);
    await runRound('cancellation');
    assert.equal(samples.at(-1).results.baseline.semanticReport.journeysClosed,1);
    const totals=Object.fromEntries(variants.map(({name})=>[name,Object.fromEntries(
      ['receivedBytes','sentBytes','dataRows','wallMs','cpuMs','evidenceRows','hits','fallbacks','stopRowsWritten'].map(k=>[k,samples.reduce((n,r)=>n+r.results[name][k],0)]))]));
    const additionalEvidence=await growReplayHistory(admin,testDate);
    const stress=await bounded.run('long-history');
    const warm=await bounded.run('long-history-unchanged');
    assert.ok(stress.rowsFetched>=additionalEvidence);
    assert.equal(warm.rowsFetched,0);
    bounded.clear();
    const restart=await bounded.run('restart');
    assert.equal(restart.rowsFetched,restart.oracleRows);
    bounded.setLimit(4);
    const evicted=await bounded.run('eviction');
    assert.ok(evicted.misses>0&&evicted.peakEntries<=4);
    const boundedReplay={additionalEvidence,pageSize:128,cacheByteLimit:1048576,samples:bounded.samples};
    console.log('CANONICAL_BOUNDED_TOTAL '+JSON.stringify(boundedReplay));
    const memory=await isolatedMemoryStudy({admin,workerUrl,directory,date:shiftDate(studyBaseDate,2),seed});
    const productConcurrency=await probeProductVersions(admin,testDate);
    console.log('CANONICAL_PRODUCT_CONCURRENCY '+JSON.stringify(productConcurrency));
    const versionStudy=await auditEvidenceVersion({admin,workerUrl,directory,date:studyBaseDate});
    const report={version:6,productConcurrency,versionStudy,memory,boundedReplay,testDate,cycles:24,trains:12,semanticEquality:true,scope:'forced replay; every variant starts from identical canonical rows via disposable outer transactions and savepoints; compares revisions and logical state excluding updated_at; includes skip and cancellation; no live concurrency; checkpoint caches raw rows and replays all of them',samples,totals};
    console.log('CANONICAL_EXPERIMENT_TOTAL '+JSON.stringify({totals,rounds:samples.length,semanticEquality:true}));
    return report;
  }finally{await Promise.all([...variants.map(v=>v.close()),bounded.close()]);await seed.end();}
}
