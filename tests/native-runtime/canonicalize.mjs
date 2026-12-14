import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { mkdirSync,writeFileSync } from 'node:fs';
import { mkdtemp,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve,join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { prepareDatabase,workerPool,importFixture,prepareFeeds } from '../../tests/helpers/resource-audit-workload.mjs';
import { audit,envelopes,pb,evidenceRow,rowsAsJson } from './fixture-envelopes.mjs';
const output=resolve('rust-canonical-report'),binary=resolve('crates/worker-native/target/release/atodotren-native');
import { snapshot } from './canonical-snapshot.mjs';
// Canonicalization consumes raw evidence and a timetable, not the old
// writer. Seed the known protobuf fixture through verified normalization and
// insert the resulting observations directly into the disposable database.
async function store(pool,dir,date,bytes){
 const [{batch}]=envelopes(join(dir,'input'),date,[{kind:'trip_updates',bytes}]);
 const ops=batch.operations;
 assert.ok(ops.length>0&&ops.every(o=>o.kind==='stop_evidence'));
 assert.equal(batch.invalidCount,0);assert.equal(batch.unmatchedCount,0);
 const rows=ops.map(evidenceRow),columns=Object.keys(rows[0]).join(',');
 const inserted=await pool.query('INSERT INTO ingest.stop_evidence ('+columns+') SELECT '+columns+' FROM jsonb_populate_recordset(NULL::ingest.stop_evidence,$1::jsonb)',[JSON.stringify(rows)]);
 assert.equal(inserted.rowCount,ops.length);
 return ops;
}
function reportContract(created,updated,canceled=0){
 const n=created+updated;
 return {journeysCreated:created,journeysUpdated:updated,journeysClosed:canceled,journeyStopsMaterialized:created*13,
   statuses:{pending:(n-canceled)*10,reported_only:(n-canceled)*3,observed_presence:0,skipped:0,canceled:canceled*13,missing_evidence:0},
   discrepancyCount:0,ignoredStaleEvidence:0,ignoredDuplicateEvidence:0,unresolvedInput:0,ambiguousInput:0,errors:{}};
}
async function expectedState(pool,date,first,last,cancellation=null){
 // Fetch only opaque identifiers and the current evidence token. Times and
 // topology are defined by the generated timetable, not by canonical rows.
 const {rows:[ids]}=await pool.query("SELECT v.id::text AS version,v.network_id::text AS network,m.line_id::text AS line,p.branch_id::text AS branch,p.service_pattern_id::text AS pattern,n.timezone FROM gtfs_static.feed_version v JOIN core.network n ON n.id=v.network_id JOIN gtfs_static.route_line_map m ON m.feed_version_id=v.id AND m.route_id='10T0001C1' JOIN gtfs_static.trip_pattern_map p ON p.feed_version_id=v.id AND p.trip_id='10TRIP-METER-0000' WHERE v.status='active'");
 const {rows:stations}=await pool.query("SELECT stop_id,station_id::text AS station FROM gtfs_static.stop_station_map WHERE feed_version_id=$1 AND stop_id IN ('10STOP-A','10STOP-B','10STOP-C')",[ids.version]);
 assert.equal(stations.length,3);
 const station=Object.fromEntries(stations.map(x=>[x.stop_id,x.station]));
 const {rows:versions}=await pool.query("SELECT source_trip_id,version::text FROM ingest.journey_evidence_version WHERE service_date=$1::date ORDER BY source_trip_id",[date]);
 assert.equal(versions.length,120);
 const tokens=new Map(versions.map(x=>[x.source_trip_id,x.version]));
 // The SQL service-day conversion is a shared contract, including DST.
 // Derive every requested instant without reading any canonical output rows.
 const seconds=[...new Set(Array.from({length:120},(_,i)=>Array.from({length:13},(_,j)=>18000+(320+i)*45+j*120)).flat())];
 const {rows:times}=await pool.query("SELECT s,core.service_instant($1::date,s,$2) AS at FROM unnest($3::integer[]) s",[date,ids.timezone,seconds]);
 const schedule=new Map(times.map(row=>[row.s,row.at.toISOString()]));
 const scheduled=seconds=>{const at=schedule.get(seconds);assert.ok(at);return at;};
 const firstByKey=new Map(first.map(o=>[o.evidenceKey,o]));
 const lastByTrip=new Map();
 for(const o of last){
  if(!lastByTrip.has(o.sourceTripId))lastByTrip.set(o.sourceTripId,[]);
  lastByTrip.get(o.sourceTripId).push(o);
 }
 assert.equal(lastByTrip.size,120);
 const journeys=[],stops=[];
 for(let i=0;i<120;i++){
  const source_trip_id='10TRIP-METER-'+String(320+i).padStart(4,'0'),firstSeconds=18000+(320+i)*45;
  const predictions=lastByTrip.get(source_trip_id);
  assert.equal(predictions.length,3);
  const isCanceled=cancellation?.sourceTripId===source_trip_id;
  const finalAt=isCanceled?cancellation.capturedAt:null;
  const lastAt=finalAt??predictions[0].capturedAt;
  const common={service_date:date,feed_version_id:ids.version,source_trip_id,
    matching_method:'active-exact-trip',matching_version:'madrid-v1',canonical_algorithm_version:'canonical-v1',repair_version:0,finalized_at:finalAt};
  journeys.push({...common,network_id:ids.network,line_id:ids.line,branch_id:ids.branch,service_pattern_id:ids.pattern,
    start_time:null,start_date_source:'provided',direction:0,scheduled_start_seconds:firstSeconds,scheduled_end_seconds:firstSeconds+12*120,
    scheduled_start_at:scheduled(firstSeconds),scheduled_end_at:scheduled(firstSeconds+12*120),
    trip_relationship:isCanceled?'CANCELED':'SCHEDULED',lifecycle_status:isCanceled?'canceled':'open',matching_confidence:1,
    first_evidence_at:firstByKey.get(predictions[0].evidenceKey).capturedAt,last_evidence_at:lastAt,
    revision:cancellation?3:2,opportunity_source:'realtime_evidence',evidence_version:tokens.get(source_trip_id)});
  for(let j=0;j<13;j++){
   const stopId=j===12?'10STOP-B':['10STOP-A','10STOP-B','10STOP-C'][j%3];
   const prediction=predictions.find(o=>o.stopSequence===j+1);
   const original=prediction?firstByKey.get(prediction.evidenceKey):null;
   if(prediction)assert.equal(prediction.arrivalDelay,30+i%20+(cancellation?2:1));
   stops.push({...common,stop_sequence:j+1,source_stop_id:stopId,station_id:station[stopId],
     scheduled_arrival_seconds:firstSeconds+j*120,scheduled_arrival_at:scheduled(firstSeconds+j*120),
     renfe_arrival_delay_seconds:prediction?.arrivalDelay??null,
     selected_delay_seconds:isCanceled?null:prediction?.arrivalDelay??null,
     selected_delay_source:isCanceled||!prediction?null:'provided_delay',
     evidence_status:isCanceled?'canceled':prediction?'reported_only':'pending',
     evidence_first_captured_at:original?.capturedAt??null,evidence_selected_captured_at:prediction?.capturedAt??null,
     evidence_selected_source_at:prediction?new Date(prediction.sourceTimestamp*1000).toISOString():null,
     evidence_selected_idempotency_key:prediction?.idempotencyKey??null,stop_relationship:'SCHEDULED',revision:1});
  }
 }
 return {
  journeys:await rowsAsJson(pool,'core.journey',journeys,'service_date,feed_version_id,source_trip_id,start_time',['id','created_at','updated_at']),
  stops:await rowsAsJson(pool,'core.journey_stop',stops,'service_date,feed_version_id,source_trip_id,stop_sequence',['journey_id','updated_at'])
 };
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
 try{
  await importFixture(pool,dir);
  const date=(await admin.query('SELECT current_date::text AS date')).rows[0].date;
  await pool.query('SELECT ingest.ensure_realtime_partitions($1::date)',[date]);
  const workload=prepareFeeds({date,scenario:'running',trains:120,count:4});
  const first=await store(pool,dir,date,workload.feeds[0].trip_updates);
  const second=await store(pool,dir,date,workload.feeds[1].trip_updates);
  const run=async(name,limits,expectedReports,expected)=>{
   const file=join(output,name+'.json'),options=limits.map(limit=>({serviceDate:date,limit}));
   const {reports}=audit('canonicalize',file,{options});
   assert.deepEqual(reports,expectedReports,name+' reports');
   assert.deepEqual(await snapshot(pool),expected,name+' complete durable state');
   const repeated=audit('canonicalize',file,{options:[{serviceDate:date,limit:100}]});
   assert.deepEqual(repeated.reports,[reportContract(0,0)]);
   assert.deepEqual(await snapshot(pool),expected,name+' idempotence in a fresh process');
   data.push({name,reports});
   console.log('CANONICALIZE CONTRACT OK '+name);
  };
  await run('create',[12,100,100,100],[12,100,8,0].map(n=>reportContract(n,0)),await expectedState(pool,date,first,second));
  const third=await store(pool,dir,date,workload.feeds[2].trip_updates);
  // One late cancellation with no vehicle presence.
  const source=pb.FeedMessage.decode(workload.feeds[3].trip_updates);
  const target=source.entity[0].tripUpdate.trip;
  const stamp=Number(source.header.timestamp)+30;
  const canceled=pb.FeedMessage.encode({header:{gtfsRealtimeVersion:'2.0',timestamp:stamp},entity:[{id:'cancel-fixture',tripUpdate:{trip:{tripId:target.tripId,routeId:target.routeId,startDate:target.startDate,scheduleRelationship:3},timestamp:stamp}}]}).finish();
  const [cancellation]=await store(pool,dir,date,canceled);
  assert.equal(cancellation.classification,'trip_cancellation');
  await run('update',[100,100,100],[reportContract(0,100,1),reportContract(0,20),reportContract(0,0)],await expectedState(pool,date,first,third,cancellation));
  // Preserve the real advisory-lock and SIGTERM boundary test.
  await store(pool,dir,date,workload.feeds[3].trip_updates);
  await interruptedMaintenance(admin,pool,date);
  writeFileSync(join(output,'report.json'),JSON.stringify(data,null,2));
 }finally{await pool.end();await admin.end();await rm(dir,{recursive:true,force:true});}
}
await report();
