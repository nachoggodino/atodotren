import assert from 'node:assert/strict';
import { Pool } from 'pg';
import { URL } from 'node:url';
import { performance } from 'node:perf_hooks';
import { prepareFeeds, shiftDate } from './resource-audit-workload.mjs';
import { nativeAudit, seedNativeHistory } from './native-history-fixture.mjs';
import { createPostgresMeter } from './postgres-meter.mjs';
import { cycleMs } from './database-transfer-workload.mjs';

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
// and explicitly verifies native discovery of a late-only write.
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

async function growReplayHistory(admin,date,trains=12,perTrain=1000){
  const names=(await admin.query(`SELECT attname FROM pg_attribute WHERE attrelid='ingest.stop_evidence'::regclass
    AND attnum>0 AND NOT attisdropped AND attname<>'id' ORDER BY attnum`)).rows.map(r=>r.attname);
  const fields=names.map(n=>{
    if(n==='captured_at')return 'seed.captured_at+make_interval(secs=>3600+g.n)';
    if(n==='source_timestamp')return 'seed.source_timestamp+3600+g.n';
    if(['idempotency_key','evidence_checksum'].includes(n))return "sha256(convert_to(encode(seed."+n+",'hex')||'bounded-stress-'||g.n,'UTF8'))";
    if(n==='renfe_arrival_delay')return 'coalesce(seed.renfe_arrival_delay,0)+g.n%31';
    return 'seed.'+n;
  });
  const result=await admin.query('INSERT INTO ingest.stop_evidence ('+names.join(',')+') SELECT '+fields.join(',')+
    " FROM (SELECT DISTINCT ON (source_trip_id) * FROM ingest.stop_evidence WHERE service_date=$1 AND evidence_classification='reported_prediction' ORDER BY source_trip_id,captured_at DESC,id DESC) seed CROSS JOIN generate_series(1,$2::integer) g(n)",[date,perTrain]);
  assert.equal(result.rowCount,trains*perTrain);
  return result.rowCount;
}


// Check the real partition identity and lock ordering used by native replay.
// This is a disposable empty future partition; no product migration or trigger
// substitution is necessary.
async function probePartitionIdentity(admin,date){
  const childDate=(await admin.query(`SELECT day::text AS date
    FROM (SELECT CURRENT_DATE+n AS day FROM generate_series(1,7) n) days
    WHERE NOT EXISTS (SELECT 1 FROM ingest.stop_evidence WHERE captured_at>=day::timestamptz AND captured_at<(day+1)::timestamptz)
    ORDER BY (day=$1::date+1) DESC,day DESC LIMIT 1`,[date])).rows[0]?.date;
  assert.ok(childDate);
  const child='stop_evidence_'+childDate.replaceAll('-','');
  assert.match(child,/^stop_evidence_\d{8}$/);
  await admin.query('SELECT ingest.ensure_realtime_partitions($1::date)',[childDate]);
  assert.equal(Number((await admin.query('SELECT count(*) AS n FROM ingest.'+child)).rows[0].n),0);
  const identity=async db=>(await db.query("SELECT string_agg(relid::oid::text||':'||pg_relation_filenode(relid)::text,',' ORDER BY relid::oid) AS identity FROM pg_partition_tree('ingest.stop_evidence') WHERE isleaf")).rows[0].identity;
  const pool=new Pool({connectionString:process.env.TEST_ADMIN_DATABASE_URL,ssl:false,max:2,statement_timeout:15000});
  const reader=await pool.connect(),writer=await pool.connect();
  try{
    const before=await identity(admin);
    await reader.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await reader.query('LOCK TABLE ONLY ingest.stop_evidence IN ACCESS SHARE MODE');
    assert.equal(await identity(reader),before);
    await writer.query('BEGIN');
    await assert.rejects(writer.query('LOCK TABLE ONLY ingest.stop_evidence IN ACCESS EXCLUSIVE MODE NOWAIT'),{code:'55P03'});
    await writer.query('ROLLBACK');
    await reader.query('COMMIT');
    await writer.query('BEGIN');
    await writer.query('LOCK TABLE ONLY ingest.stop_evidence IN ACCESS EXCLUSIVE MODE NOWAIT');
    await writer.query('LOCK TABLE ONLY ingest.'+child+' IN ACCESS EXCLUSIVE MODE NOWAIT');
    await writer.query('DROP TABLE ingest.'+child);
    await writer.query('COMMIT');
    const dropped=await identity(admin);assert.notEqual(dropped,before);
    await admin.query('SELECT ingest.ensure_realtime_partitions($1::date)',[childDate]);
    assert.notEqual(await identity(admin),dropped);
    return {retentionLock:true,dropInvalidates:true,recreateInvalidates:true};
  }finally{
    for(const c of [reader,writer]){try{await c.query('ROLLBACK');}finally{c.release();}}
    await pool.end();
  }
}

export async function auditCanonicalization({admin,workerUrl,directory,date}){
  assert.equal((await admin.query('SELECT current_database() AS name')).rows[0].name,'atodotren_transfer');
  const testDate=shiftDate(date,2);
  assert.equal((await admin.query('SELECT EXISTS (SELECT 1 FROM ingest.stop_evidence WHERE service_date=$1) AS occupied',[testDate])).rows[0].occupied,false);
  const workload=prepareFeeds({date:testDate,scenario:'running',trains:12,count:24});
  const ingestBatch=(start,count)=>seedNativeHistory({databaseUrl:workerUrl,directory,label:'canonical-'+start,
    workload:{...workload,start:workload.start+start*cycleMs,feeds:workload.feeds.slice(start,start+count),count}});
  const samples=[];
  const measure=async(label,check)=>{
    const meter=await createPostgresMeter(workerUrl);
    const before=await canonicalSnapshot(admin,testDate);
    const started=performance.now();
    try{
      const {reports}=await nativeAudit(meter.url,directory,'canonicalize',{options:[
        {serviceDate:testDate,limit:100},{serviceDate:testDate,limit:100}
      ]});
      const [report,noop]=reports;
      assert.deepEqual(report.errors,{});
      assert.deepEqual(noop.errors,{});
      assert.equal(noop.journeysCreated+noop.journeysUpdated,0,'Native discovery must drain');
      const after=await canonicalSnapshot(admin,testDate);
      assert.equal(after.filter(x=>x.family==='journey').length,12);
      assert.ok(after.filter(x=>x.family==='stop').length>=36);
      check?.(report,after,before);
      const pending=(await admin.query(`SELECT count(*)::int AS n FROM core.journey j
        JOIN ingest.journey_evidence_version v ON v.service_date=j.service_date AND v.feed_version_id=j.feed_version_id AND v.source_trip_id=j.source_trip_id AND v.start_time IS NOT DISTINCT FROM j.start_time
        WHERE j.service_date=$1 AND j.finalized_at IS NULL AND j.evidence_version IS DISTINCT FROM v.version`,[testDate])).rows[0].n;
      assert.equal(pending,0,'Every open canonical journey must match its evidence watermark');
      const wire=meter.snapshot();
      assert.ok(wire.receivedBytes>0&&wire.sentBytes>0&&wire.dataRowBytes<=wire.receivedBytes);
      const row={label,report,noop,wire,wallMs:performance.now()-started};
      samples.push(row);console.log('NATIVE_CANONICAL_OPERATION '+JSON.stringify(row));
      return row;
    }finally{await meter.close();}
  };
  await ingestBatch(0,4);
  await measure('create',r=>assert.equal(r.journeysCreated,12));
  await measure('unchanged',(r,after,before)=>{assert.equal(r.journeysCreated+r.journeysUpdated,0);assert.deepEqual(after,before);});
  for(let start=4;start<24;start+=4){
    await ingestBatch(start,4);
    await measure('cycle-'+(start+4),r=>assert.equal(r.journeysCreated,0));
    if(start===12){
      await insertLateEvidence(admin,testDate,'older-capture',-1);
      await measure('late-capture',r=>assert.equal(r.journeysUpdated,1));
      await insertLateEvidence(admin,testDate,'equal-capture',0);
      await measure('equal-capture',r=>assert.equal(r.journeysUpdated,1));
    }
  }
  await insertStatusEvidence(admin,testDate,'stop_skipped',30);
  await measure('skipped-stop',(r,after)=>{
    assert.equal(r.journeysUpdated,1);
    assert.ok(after.some(x=>x.family==='stop'&&x.value.evidence_status==='skipped'));
  });
  const productConcurrency=await probeProductVersions(admin,testDate);
  await measure('concurrent-version-invalidation',r=>assert.equal(r.journeysUpdated,1));
  const partitionIdentity=await probePartitionIdentity(admin,testDate);
  const additionalEvidence=await growReplayHistory(admin,testDate);
  await measure('long-history',r=>assert.equal(r.journeysUpdated,12));
  await measure('long-history-unchanged',(r,after,before)=>{assert.equal(r.journeysUpdated,0);assert.deepEqual(after,before);});
  await insertStatusEvidence(admin,testDate,'trip_cancellation',60);
  await measure('cancellation',(r,after)=>{
    assert.equal(r.journeysClosed,1);
    assert.equal(after.filter(x=>x.family==='journey'&&['canceled','partially_canceled'].includes(x.value.lifecycle_status)).length,1);
  });
  const result={version:7,runtime:'rust',testDate,cycles:24,trains:12,productConcurrency,partitionIdentity,additionalEvidence,samples,
    scope:'Native committed canonicalization against real disposable schema; each operation includes a no-op discovery in the same process, but starts with a cold process. Long history, late/equal timestamps, skip/cancel, real ledger concurrency, partition identity and unchanged-state checks. Historical TypeScript variants and candidate-trigger comparisons are preserved in Git history, not executed.'};
  console.log('NATIVE_CANONICAL_TOTAL '+JSON.stringify(result));return result;
}
