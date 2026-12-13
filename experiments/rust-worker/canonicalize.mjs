import assert from 'node:assert/strict';
import { spawn,spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { mkdirSync,writeFileSync,readFileSync,appendFileSync } from 'node:fs';
import { mkdtemp,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve,join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { prepareDatabase,workerPool,importFixture,prepareFeeds } from '../../tests/helpers/resource-audit-workload.mjs';
import { decodeFeed,normalizeFeed,loadStaticMatchIndex,protobufTypes as pb } from '../../packages/gtfs-realtime/dist/index.js';
import { acceptEvidence,insertEvidenceBatch,EVIDENCE_BATCH_SIZE } from '../../packages/gtfs-realtime/dist/evidence-writer.js';
import { canonicalizeJourneys,CanonicalCheckpointCache } from '../../packages/canonical-journeys/dist/index.js';
const output=resolve('rust-canonical-report'),binary=resolve('experiments/rust-worker/lab/target/release/atodotren-rust-lab');
const fields=['journeysCreated','journeysUpdated','journeysClosed','journeyStopsMaterialized','statuses','discrepancyCount','ignoredStaleEvidence','ignoredDuplicateEvidence','unresolvedInput','ambiguousInput','errors'];
const project=r=>Object.fromEntries(fields.map(k=>[k,r[k]]));
async function snapshot(db){
 const out={};
 for(const [k,sql] of [
  ['journeys',"SELECT COALESCE(jsonb_agg(to_jsonb(j)-'id'-'created_at'-'updated_at' ORDER BY service_date,feed_version_id,source_trip_id,start_time),'[]'::jsonb)::text AS snapshot FROM core.journey j"],
  ['stops',"SELECT COALESCE(jsonb_agg(to_jsonb(s)-'journey_id'-'updated_at' ORDER BY s.service_date,j.feed_version_id,j.source_trip_id,j.start_time,s.stop_sequence),'[]'::jsonb)::text AS snapshot FROM core.journey_stop s JOIN core.journey j ON j.service_date=s.service_date AND j.id=s.journey_id"]
 ])out[k]=JSON.parse((await db.query(sql)).rows[0].snapshot);
 return out;
}
async function ts(f){
 // Independent disposable oracle DB: actual per-journey transactions and
 // commits, exactly as TS maintenance runs them. No savepoint surrogate.
 const pool=workerPool('atodotren_audit_upgrade'),reports=[],cache=new CanonicalCheckpointCache();
 try{
  for(const opts of f.options)reports.push(project(await canonicalizeJourneys({pool,checkpointCache:cache,...opts})));
  return {reports};
 }finally{await pool.end();}
}
function sample(v,file,tag){
 const time=join(output,tag+'.time'),args=v==='rust'?[binary,'canonicalize',file,'1']:[process.execPath,process.argv[1],'child',file];
 const r=spawnSync('/usr/bin/time',['-f','%U %S %M %e','-o',time,...args],{encoding:'utf8',timeout:240000,maxBuffer:64*1024*1024});
 assert.equal(r.status,0,r.error?.message??r.stderr);
 const {result,workMs}=JSON.parse(r.stdout),[u,s,rss,wall]=readFileSync(time,'utf8').trim().split(/\s+/).map(Number);
 return {result,workMs,cpuMs:(u+s)*1000,rssMiB:rss/1024,wall};
}
async function store(pool,bytes){
 const feed=decodeFeed(bytes,'trip_updates'),capturedAt=new Date(feed.headerTimestamp*1000);
 const date=capturedAt.toISOString().slice(0,10);
 const idx=await loadStaticMatchIndex(pool,feed.entities.map(e=>e.trip),[],[],[date]);
 const ops=normalizeFeed(feed,capturedAt,idx).operations.filter(x=>x.kind==='stop_evidence');
 const client=await pool.connect();
 try{
  await client.query('BEGIN');
  await client.query('SELECT ingest.ensure_realtime_partitions($1::date)',[date]);
  let pending=[];
  for(const op of ops)if(await acceptEvidence(client,op)){pending.push(op);if(pending.length===EVIDENCE_BATCH_SIZE){await insertEvidenceBatch(client,pending);pending=[];}}
  await insertEvidenceBatch(client,pending);await client.query('COMMIT');
 }finally{client.release();}
 return ops;
}

async function interruptedMaintenance(admin,pool,day){
 const dirtySql="SELECT v.feed_version_id::text,v.source_trip_id,v.service_date::text,v.start_time FROM ingest.journey_evidence_version v JOIN core.journey j ON j.service_date=v.service_date AND j.feed_version_id=v.feed_version_id AND j.source_trip_id=v.source_trip_id AND j.start_time IS NOT DISTINCT FROM v.start_time WHERE v.service_date=$1::date AND j.finalized_at IS NULL AND j.evidence_version IS DISTINCT FROM v.version ORDER BY v.service_date,v.feed_version_id,v.source_trip_id,v.start_time";
 const pending=(await pool.query(dirtySql,[day])).rows;
 assert.ok(pending.length>1,'need multiple dirty journeys for stop-boundary test');
 const first=pending[0],key=[first.feed_version_id,first.source_trip_id,first.service_date,first.start_time??''].join('\x1f');
 const blocker=await pool.connect();let child,done,deadline;
 try{
  await blocker.query('BEGIN');
  await blocker.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[key]);
  const env={...process.env,ATODOTREN_NATIVE_EXPERIMENT:'true',DATABASE_URL:process.env.TEST_WORKER_DATABASE_URL,DATABASE_SSL_MODE:'disable',DATABASE_CA_CERT_PATH:'',MAINTENANCE_INTERVAL_MS:'60000',MAINTENANCE_FINALIZE_AFTER:'00:00',MAINTENANCE_FINALIZE_BEFORE:'00:01',MAINTENANCE_PILOT_RETENTION:'false'};
  child=spawn(binary,['maintain'],{env});let stdout='',stderr='';
  child.stdout.on('data',d=>stdout+=d);child.stderr.on('data',d=>stderr+=d);
  done=new Promise((res,rej)=>{child.on('error',rej);child.on('close',(code,signal)=>code===0?res({report:JSON.parse(stdout),stderr}):rej(Error('active maintenance '+code+' '+signal+' '+stderr)))});
  done.catch(()=>{});
  deadline=setTimeout(()=>child.kill('SIGKILL'),30000);deadline.unref();
  let waiting=false;
  for(let n=0;n<200;n++){
   waiting=(await admin.query("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE application_name='atodotren-maintenance-native' AND wait_event_type='Lock' AND wait_event='advisory') AS waiting")).rows[0].waiting;
   if(waiting)break;await sleep(50);
  }
  assert.ok(waiting,'maintenance did not enter the real advisory lock wait');
  const start=performance.now();assert.ok(child.kill('SIGTERM'));
  // Complete only the current transaction. The remaining batch must not start.
  await sleep(100);await blocker.query('COMMIT');
  const {report,stderr:log}=await done;
  assert.equal(report.stoppedBySignal,true);assert.equal(report.cyclesAttempted,1);assert.equal(report.operationFailures,0);
  const event=log.split('\n').filter(l=>l.includes('"event":"maintenance.cycle"')).map(JSON.parse).at(-1);
  assert.deepEqual(event.operations.map(o=>o.kind),['canonicalize']);
  assert.equal(event.operations[0].counts.journeysUpdated,1);
  const remaining=(await pool.query(dirtySql,[day])).rows;
  assert.equal(remaining.length,pending.length-1);
  const shutdownMs=performance.now()-start;assert.ok(shutdownMs<5000);
  console.log('ACTIVE SQL SHUTDOWN AT DURABLE TRANSACTION BOUNDARY OK '+JSON.stringify({shutdownMs,before:pending.length,remaining:remaining.length}));
 }finally{
  if(deadline)clearTimeout(deadline);
  await blocker.query('ROLLBACK').catch(()=>{});blocker.release();
  if(child&&child.exitCode===null&&child.signalCode===null){child.kill('SIGKILL');await done?.catch(()=>{});}
 }
}

async function report(){
 mkdirSync(output,{recursive:true});
 const admin=await prepareDatabase(),pool=workerPool(),dir=await mkdtemp(join(tmpdir(),'rust-canonicalize-')),data=[];
 let oracleAdmin,oraclePool;
 try{
  // The helper and shell guard require the local disposable audit instance.
  await admin.query('CREATE DATABASE atodotren_audit_upgrade');
  oracleAdmin=await prepareDatabase('atodotren_audit_upgrade');oraclePool=workerPool('atodotren_audit_upgrade');
  await importFixture(pool,dir);await importFixture(oraclePool,dir);
  const date=(await admin.query('SELECT current_date::text AS date')).rows[0].date;
  const workload=prepareFeeds({date,scenario:'running',trains:120,count:4});
  const storeBoth=async bytes=>{const a=await store(pool,bytes),b=await store(oraclePool,bytes);assert.deepEqual(a,b,'identical normalized evidence input');return a;};
  await storeBoth(workload.feeds[0].trip_updates);
  await storeBoth(workload.feeds[1].trip_updates);
  const run=async(name,options,verify)=>{
   const file=join(output,name+'.json');writeFileSync(file,JSON.stringify({options}));
   assert.deepEqual(await snapshot(pool),await snapshot(oraclePool),'identical pre-operation state');
   const tsResult=sample('ts',file,name+'-ts');
   const expected=await snapshot(oraclePool);
   const native=sample('rust',file,name+'-rust');
   assert.deepEqual(native.result.reports,tsResult.result.reports,name+' reports');
   const state=await snapshot(pool);
   assert.deepEqual(state,expected,name+' durable materialization');
   verify(native.result.reports,state);
   for(const [v,s] of [['ts',tsResult],['rust',native]]){const {result,...m}=s;data.push({name,v,...m});}
   console.log('CANONICALIZE PARITY OK '+name);
  };
  await run('create',[{serviceDate:date,limit:12},{serviceDate:date,limit:100},{serviceDate:date,limit:100},{serviceDate:date,limit:100}],(r,state)=>{
   assert.deepEqual(r.map(x=>x.journeysCreated),[12,100,8,0]);
   assert.equal(state.journeys.length,120);assert.ok(state.stops.length>=360);
   assert.ok(state.journeys.every(j=>j.evidence_version!==null&&j.lifecycle_status==='open'));
  });
  const third=await storeBoth(workload.feeds[2].trip_updates);
  assert.ok(third.length>0);
  // One late cancellation with no vehicle presence, exercising final state and all stops.
  const source=decodeFeed(workload.feeds[3].trip_updates,'trip_updates');
  const target=source.entities[0].trip;
  const stamp=source.headerTimestamp+30;
  const canceled=pb.FeedMessage.encode({header:{gtfsRealtimeVersion:'2.0',timestamp:stamp},entity:[{id:'cancel-fixture',tripUpdate:{trip:{tripId:target.tripId,routeId:target.routeId,startDate:target.startDate,startTime:target.startTime,scheduleRelationship:3},timestamp:stamp}}]}).finish();
  await storeBoth(canceled);
  await run('update',[{serviceDate:date,limit:100},{serviceDate:date,limit:100},{serviceDate:date,limit:100}],(r,state)=>{
   assert.equal(r.reduce((n,x)=>n+x.journeysCreated,0),0);
   assert.ok(r.reduce((n,x)=>n+x.journeysUpdated,0)>0);
   assert.equal(r.at(-1).journeysUpdated,0);
   assert.equal(state.journeys.filter(j=>j.lifecycle_status==='canceled').length,1);
   const j=state.journeys.find(j=>j.lifecycle_status==='canceled');
   assert.ok(state.stops.filter(s=>s.source_trip_id===j.source_trip_id).every(s=>s.evidence_status==='canceled'&&s.finalized_at!==null));
  });
  // New evidence after the parity assertions: test actual SIGTERM while SQL waits.
  await storeBoth(workload.feeds[3].trip_updates);
  await interruptedMaintenance(admin,pool,date);
  const lines=['# Native canonicalization: real committed state parity','','Both runtimes use real per-journey commits on independently migrated disposable databases. Identical normalized inputs, reports and durable states are asserted. Generated IDs and wall-clock audit timestamps are excluded. Timings are exploratory, one execution per variant.','','| Case | Runtime | CPU ms | Peak RSS MiB | Work ms |','|---|---|---:|---:|---:|'];
  for(const m of data)lines.push('| '+[m.name,m.v,m.cpuMs.toFixed(0),m.rssMiB.toFixed(2),m.workMs.toFixed(2)].join(' | ')+' |');
  const md=lines.join('\n')+'\n';writeFileSync(join(output,'report.md'),md);writeFileSync(join(output,'report.json'),JSON.stringify(data,null,2));
  if(process.env.GITHUB_STEP_SUMMARY)appendFileSync(process.env.GITHUB_STEP_SUMMARY,md);console.log(md);
 }finally{if(oraclePool)await oraclePool.end();if(oracleAdmin)await oracleAdmin.end();await pool.end();await admin.end();await rm(dir,{recursive:true,force:true});}
}
if(process.argv[2]==='child'){
 const f=JSON.parse(readFileSync(process.argv[3],'utf8')),start=performance.now(),result=await ts(f);console.log(JSON.stringify({workMs:performance.now()-start,result}));
}else await report();
