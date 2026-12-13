import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync,writeFileSync,readFileSync,appendFileSync } from 'node:fs';
import { mkdtemp,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve,join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { gunzipSync } from 'node:zlib';
import { prepareDatabase,workerPool,importFixture,prepareFeeds,localAuditUrl } from '../../tests/helpers/resource-audit-workload.mjs';
import { decodeFeed,normalizeFeed,loadStaticMatchIndex,persistBatch,checksum,OutageSpool,protobufTypes as pb } from '../../packages/gtfs-realtime/dist/index.js';
const output=resolve('rust-persist-report'),binary=resolve('crates/worker-native/target/release/atodotren-native');
const [mode,path]=process.argv.slice(2);
const snapshots={
  evidence:"SELECT COALESCE(jsonb_agg(to_jsonb(e)-'id' ORDER BY captured_at,idempotency_key),'[]'::jsonb)::text FROM ingest.stop_evidence e",
  state:"SELECT COALESCE(jsonb_agg(to_jsonb(e) ORDER BY evidence_key),'[]'::jsonb)::text FROM ingest.evidence_state e",
  polls:"SELECT COALESCE(jsonb_agg(to_jsonb(e)-'id'-'persistence_duration_ms' ORDER BY captured_at,idempotency_key),'[]'::jsonb)::text FROM ingest.poll_run e",
  vehicles:"SELECT COALESCE(jsonb_agg(to_jsonb(e) ORDER BY state_key),'[]'::jsonb)::text FROM ingest.live_vehicle_state e",
  vehicleBits:"SELECT COALESCE(jsonb_agg(jsonb_build_array(state_key,encode(float8send(latitude),'hex'),encode(float8send(longitude),'hex'),encode(float4send(bearing),'hex'),encode(float4send(speed),'hex'),encode(float4send(projection_confidence),'hex')) ORDER BY state_key),'[]'::jsonb)::text FROM ingest.live_vehicle_state",
  alerts:"SELECT COALESCE(jsonb_agg(to_jsonb(e)-'updated_at' ORDER BY source_alert_id),'[]'::jsonb)::text FROM ingest.service_alert e",
  targets:"SELECT COALESCE(jsonb_agg(to_jsonb(e) ORDER BY source_alert_id,target_order),'[]'::jsonb)::text FROM ingest.service_alert_target e",
  quarantine:"SELECT COALESCE(jsonb_agg(to_jsonb(e)-'id' ORDER BY captured_at,idempotency_key),'[]'::jsonb)::text FROM ingest.quarantined_entity e",
  payloads:"SELECT COALESCE(jsonb_agg(to_jsonb(e)-'id' ORDER BY captured_at,idempotency_key),'[]'::jsonb)::text FROM ingest.filtered_payload e",
};
async function runTs(f){
  const pool=workerPool(),client=await pool.connect();
  const proxy={connect:async()=>({release(){},query:async(sql,args)=>{
    if(sql==='BEGIN')return client.query('SAVEPOINT poll_batch');
    if(sql==='COMMIT')return client.query('RELEASE SAVEPOINT poll_batch');
    if(sql==='ROLLBACK'){await client.query('ROLLBACK TO SAVEPOINT poll_batch');return client.query('RELEASE SAVEPOINT poll_batch');}
    return client.query(sql,args);
  }})};
  try{
    await client.query('BEGIN');
    const counts=[];
    for(const env of f.envelopes){
      try{const r=await persistBatch(proxy,env.poll,env.batch);counts.push({ok:r});}
      catch(e){if(!env.expectError)throw e;counts.push({error:true});}
    }
    const result={counts};
    for(const [k,sql] of Object.entries(snapshots))result[k]=JSON.parse(Object.values((await client.query(sql)).rows[0])[0]);
    await client.query('ROLLBACK');return result;
  }finally{client.release();await pool.end();}
}
function sample(v,file,tag){
  const time=join(output,tag+'.time'),args=v==='rust'?[binary,'persist',file,'1']:[process.execPath,process.argv[1],'child',file];
  const r=spawnSync('/usr/bin/time',['-f','%U %S %M %e','-o',time,...args],{encoding:'utf8',timeout:240000,maxBuffer:64*1024*1024});
  assert.equal(r.status,0,r.error?.message??r.stderr);
  const {result,workMs}=JSON.parse(r.stdout),[u,s,rss,wall]=readFileSync(time,'utf8').trim().split(/\s+/).map(Number);
  let compressedBytes=0;
  for(const p of result.payloads){
    const compressed=Buffer.from(p.compressed_payload.slice(2),'hex');compressedBytes+=compressed.length;
    const plain=gunzipSync(compressed).toString('utf8');
    assert.equal(Buffer.byteLength(plain),p.uncompressed_bytes);
    assert.equal(checksum(plain),p.content_checksum);
    p.compressed_payload=plain;
  }
  return {result,workMs,cpuMs:(u+s)*1000,rssMiB:rss/1024,wall,compressedBytes};
}
async function envelope(pool,kind,bytes,date){
  const feed=decodeFeed(bytes,kind);
  const descriptors=feed.entities.flatMap(e=>e.kind==='alert'?e.targets.flatMap(t=>t.trip?[t.trip]:[]):[e.trip]);
  const routes=feed.entities.flatMap(e=>e.kind==='alert'?e.targets.flatMap(t=>t.routeId?[t.routeId]:[]):[]);
  const stops=feed.entities.flatMap(e=>e.kind==='alert'?e.targets.flatMap(t=>t.stopId?[t.stopId]:[]):[]);
  const index=await loadStaticMatchIndex(pool,descriptors,routes,stops,[date]);
  const capturedAt=new Date(feed.headerTimestamp*1000).toISOString();
  const batch=normalizeFeed(feed,new Date(capturedAt),index);
  return {poll:{capturedAt,idempotencyKey:checksum([kind,capturedAt]),feedKind:kind,startedAt:capturedAt,completedAt:capturedAt,feedHeaderTimestamp:feed.headerTimestamp,httpStatus:200,resultClass:'success',responseBytes:bytes.length,entityTotal:feed.entityTotal,matchedMadridCount:batch.matchedMadridCount,nonMadridCount:batch.nonMadridCount,unmatchedCount:batch.unmatchedCount,invalidCount:batch.invalidCount,responseDurationMs:1,persistenceDurationMs:0},batch};
}
async function makeFixture(pool,date,n){
  const running=prepareFeeds({date,scenario:'running',trains:n,count:3}),night=prepareFeeds({date,scenario:'night-alerts',count:1});
  const envelopes=[];
  for(const feeds of running.feeds)for(const kind of ['trip_updates','vehicle_positions','service_alerts']){
    let bytes=feeds[kind];
    if(kind==='vehicle_positions'){
      // Exercise exact widening of protobuf float32 coordinates to double
      // precision PostgreSQL columns, not only one synthetic coordinate.
      const message=pb.FeedMessage.decode(bytes);
      for(const [index,entity] of message.entity.entries()){
        if(!entity.vehicle?.position)continue;
        entity.vehicle.position.latitude=Math.fround(40.4+index*0.000123);
        entity.vehicle.position.longitude=Math.fround(-3.69-index*0.000137);
        entity.vehicle.position.bearing=Math.fround(index*2.013);
        entity.vehicle.position.speed=Math.fround(index*0.119);
      }
      bytes=pb.FeedMessage.encode(message).finish();
    }
    envelopes.push(await envelope(pool,kind,bytes,date));
  }
  envelopes.push(await envelope(pool,'service_alerts',night.feeds[0].service_alerts,date));
  // Capture an independently malformed Madrid entity.
  const stamp=running.start/1000+360;
  const malformed=pb.FeedMessage.encode({header:{gtfsRealtimeVersion:'2.0',timestamp:stamp},entity:[{id:'bad',tripUpdate:{trip:{routeId:'10T0001C1'}}}]}).finish();
  envelopes.push(await envelope(pool,'trip_updates',malformed,date));
  // Replay old polls and changed content; state and raw rows must remain identical.
  envelopes.push(envelopes[0],envelopes[1],envelopes[9]);
  const fresh=structuredClone(envelopes[0]),at=new Date(running.start+480000).toISOString();
  fresh.poll={...fresh.poll,capturedAt:at,startedAt:at,completedAt:at,idempotencyKey:checksum(['retry',at])};
  fresh.batch.capturedAt=at;
  for(const op of fresh.batch.operations){
    op.capturedAt=at;
    if(op.kind==='stop_evidence'){
      op.arrivalDelay=777;
      op.evidenceChecksum=checksum({evidenceKey:op.evidenceKey,arrivalTime:op.arrivalTime??null,arrivalDelay:op.arrivalDelay,tripRelationship:op.tripRelationship,stopRelationship:op.stopRelationship,classification:op.classification});
      op.idempotencyKey=checksum([op.evidenceKey,op.evidenceChecksum,at]);
    }
  }
  envelopes.push({...fresh,poll:{...fresh.poll,responseBytes:-1},expectError:true},fresh);
  return {envelopes};
}
async function verifyCommittedReplay(pool,date,dir){
  const spoolPath=join(dir,'commit-gap.sqlite'),control=join(dir,'commit-gap.json');
  const workload=prepareFeeds({date,scenario:'running',trains:12,count:3});
  // Use recent capture times even when CI starts late in the UTC day.
  const env=await envelope(pool,'trip_updates',workload.feeds[0].trip_updates,date);
  const spool=new OutageSpool(spoolPath,64*1024*1024);
  try{assert.equal(spool.enqueue(env).stored,true);}finally{spool.close();}
  function drain(stopAfterCommit){
    writeFileSync(control,JSON.stringify({stopAfterCommit}));
    const r=spawnSync(binary,['committed-replay',control,'1',spoolPath],{encoding:'utf8',timeout:120000});
    assert.equal(r.status,0,r.error?.message??r.stderr);
    return JSON.parse(r.stdout).result;
  }
  async function snapshot(){
    const result={};
    for(const k of Object.keys(snapshots))result[k]=JSON.parse(Object.values((await pool.query(snapshots[k])).rows[0])[0]);
    return result;
  }
  const first=drain(true);
  assert.deepEqual(first,{replayed:0,pending:1,dropped:0});
  const committed=await snapshot();
  assert.ok(committed.evidence.length>0);assert.equal(committed.polls.length,1);
  // A fresh Rust process sees the outstanding item and safely replays it.
  const second=drain(false);
  assert.deepEqual(second,{replayed:1,pending:0,dropped:0});
  assert.deepEqual(await snapshot(),committed);
  const third=new OutageSpool(spoolPath,64*1024*1024);
  try{assert.equal(third.stats().pendingCount,0);}finally{third.close();}
  console.log('ACTUAL COMMIT / ACK GAP PARITY OK');
  // The actual TypeScript replay CLI must recover a native-written SQLite
  // record, even when Rust committed the PostgreSQL transaction before dying.
  function enqueueNative(envelope){
    writeFileSync(control,JSON.stringify({maxBytes:64*1024*1024,maxBacklogMs:48*3600*1000,commands:[{op:'enqueue',envelope},{op:'stats'}]}));
    const r=spawnSync(binary,['spool',control,'1',spoolPath],{encoding:'utf8',timeout:120000});
    assert.equal(r.status,0,r.error?.message??r.stderr);
    const [queued,stats]=JSON.parse(r.stdout).result;
    assert.equal(queued.stored,true);assert.equal(stats.pendingCount,1);assert.equal(stats.droppedCount,0);
    const check=new OutageSpool(spoolPath,64*1024*1024);
    try{assert.equal(JSON.stringify(check.peek().envelope.batch.filteredEntities),JSON.stringify(envelope.batch.filteredEntities),'native spool must preserve TypeScript filtered-payload property order');}finally{check.close();}
  }
  function replayTs(){
    const env={PATH:process.env.PATH,TZ:'UTC',NODE_ENV:'test',LOG_LEVEL:'error',DATABASE_URL:localAuditUrl('TEST_WORKER_DATABASE_URL'),DATABASE_SSL_MODE:'disable',SQLITE_SPOOL_PATH:spoolPath,SQLITE_SPOOL_MAX_BYTES:String(64*1024*1024),SQLITE_SPOOL_MAX_BACKLOG_MS:String(48*3600*1000)};
    const r=spawnSync(process.execPath,['apps/worker/dist/cli.js','replay'],{encoding:'utf8',timeout:120000,env});
    assert.equal(r.status,0,r.error?.message??r.stderr);
    const report=JSON.parse(r.stdout);assert.equal(report.command,'replay');assert.equal(report.replayed,1);
    assert.equal(report.pending,0);assert.equal(report.spool.pendingCount,0);assert.equal(report.spool.droppedCount,0);
  }
  enqueueNative(await envelope(pool,'trip_updates',workload.feeds[1].trip_updates,date));
  assert.deepEqual(drain(true),{replayed:0,pending:1,dropped:0});
  const nativeCommitted=await snapshot();assert.equal(nativeCommitted.polls.length,2);
  replayTs();assert.deepEqual(await snapshot(),nativeCommitted,'TS rollback replay must be idempotent after Rust commit');
  // A not-yet-committed native record must also survive rollback to TS.
  enqueueNative(await envelope(pool,'trip_updates',workload.feeds[2].trip_updates,date));
  replayTs();const recovered=await snapshot();assert.equal(recovered.polls.length,3);
  assert.ok(recovered.evidence.length>nativeCommitted.evidence.length);
  assert.deepEqual(drain(false),{replayed:0,pending:0,dropped:0});
  assert.deepEqual(await snapshot(),recovered);
  // Vehicle and alert payloads have distinct nested property order contracts.
  const night=prepareFeeds({date,scenario:'night-alerts',count:1});
  for(const [kind,bytes] of [['vehicle_positions',workload.feeds[0].vehicle_positions],['service_alerts',night.feeds[0].service_alerts]]){
    const e=await envelope(pool,kind,bytes,date);
    assert.ok(e.batch.filteredEntities.length>0,kind);
    const before=await snapshot();
    enqueueNative(e);
    assert.deepEqual(drain(true),{replayed:0,pending:1,dropped:0});
    const after=await snapshot();
    assert.equal(after.polls.length,before.polls.length+1);
    assert.equal(after.payloads.length,before.payloads.length+1);
    replayTs();assert.deepEqual(await snapshot(),after,kind+' rollback must not insert duplicate filtered payloads');
  }
  console.log('NATIVE SQLITE → TYPESCRIPT ROLLBACK WITH COMMITTED AND UNCOMMITTED RECORDS OK (ALL FEED TYPES)');
}
async function report(){
  mkdirSync(output,{recursive:true});
  const admin=await prepareDatabase(),pool=workerPool(),dir=await mkdtemp(join(tmpdir(),'rust-persist-'));
  const data=[];
  try{
    await importFixture(pool,dir);
    const date=(await admin.query('SELECT current_date::text AS date')).rows[0].date;
    await pool.query('SELECT ingest.ensure_realtime_partitions($1::date)',[date]);
    for(const n of [12,120]){
      const f=await makeFixture(pool,date,n),file=join(output,'fixture-'+n+'.json');
      writeFileSync(file,JSON.stringify(f));
      let expected;
      for(let i=0;i<3;i++)for(const v of (i%2===0?['ts','rust']:['rust','ts'])){
        const {result,...m}=sample(v,file,n+'-'+i+'-'+v);
        if(expected===undefined)expected=result;
        assert.deepEqual(result,expected,'full batch schema parity '+n+' '+v);
        assert.equal(result.counts.at(-2).error,true);assert.ok(result.counts.at(-1).ok.evidenceInserted>0);
        for(const k of ['evidence','state','polls','vehicles','vehicleBits','alerts','targets','quarantine','payloads'])assert.ok(result[k].length>0,k);
        data.push({n,v,...m});
      }
      assert.equal(Number((await admin.query('SELECT count(*) FROM ingest.stop_evidence')).rows[0].count),0);
      console.log('FULL POLL PARITY OK '+n);
    }
    const lines=['# Native full poll persistence','','| Trains | Runtime | CPU ms | Peak RSS MiB | Work ms | Gzip bytes |','|---:|---|---:|---:|---:|---:|'];
    for(const n of [12,120])for(const v of ['ts','rust']){const xs=data.filter(x=>x.n===n&&x.v===v),med=k=>xs.map(x=>x[k]).sort((a,b)=>a-b)[1];lines.push('| '+[n,v,med('cpuMs').toFixed(0),med('rssMiB').toFixed(2),med('workMs').toFixed(2),med('compressedBytes')].join(' | ')+' |');}
    const md=lines.join('\n')+'\n';writeFileSync(join(output,'report.md'),md);writeFileSync(join(output,'report.json'),JSON.stringify(data,null,2));if(process.env.GITHUB_STEP_SUMMARY)appendFileSync(process.env.GITHUB_STEP_SUMMARY,md);console.log(md);
    await verifyCommittedReplay(pool,date,dir);
  }finally{await pool.end();await admin.end();await rm(dir,{recursive:true,force:true});}
}
if(mode==='child'){
  const f=JSON.parse(readFileSync(path,'utf8')),start=performance.now(),result=await runTs(f);
  console.log(JSON.stringify({workMs:performance.now()-start,result}));
}else await report();
