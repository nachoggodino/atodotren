import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync,writeFileSync } from 'node:fs';
import { mkdtemp,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve,join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { prepareDatabase,workerPool,importFixture,prepareFeeds } from '../../tests/helpers/resource-audit-workload.mjs';
import { audit,envelopes,checksum,pb,evidenceRow,stateRow,rowsAsJson } from './fixture-envelopes.mjs';
const output=resolve('rust-persist-report'),binary=resolve('crates/worker-native/target/release/atodotren-native');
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
// Independent row contracts for the known fixture, not a second writer.
// Fixed ordering is part of the persisted madrid-json-gzip-v1 wire format.
const pick=(v,keys)=>Object.fromEntries(keys.split(' ').filter(k=>Object.hasOwn(v,k)).map(k=>[k,v[k]]));
const trip=t=>pick(t,'tripId routeId startDate startTime scheduleRelationship');
function payload(batch){
  const entities=batch.filteredEntities.map(e=>{
    if(batch.feedKind==='trip_updates')return {
      ...pick(e,'entityId'),trip:trip(e.trip),
      stopUpdates:e.stopUpdates.map(s=>pick(s,'stopSequence stopId arrivalTime arrivalDelay relationship')),...pick(e,'timestamp')
    };
    if(batch.feedKind==='vehicle_positions')return {
      ...pick(e,'entityId'),trip:trip(e.trip),...pick(e,'vehicleId timestamp latitude longitude currentStopSequence stopId currentStatus')
    };
    return {...pick(e,'entityId'),activePeriods:e.activePeriods.map(p=>pick(p,'start end')),
      ...pick(e,'cause effect headerText descriptionText url'),
      targets:e.targets.map(t=>pick(t,'order feedVersionId routeId lineId stopId stationId tripId'))};
  });
  return JSON.stringify({version:1,feedKind:batch.feedKind,headerTimestamp:batch.headerTimestamp,entities});
}
const snake=k=>k.replace(/[A-Z]/g,c=>'_'+c.toLowerCase());
const row=(v,keys)=>Object.fromEntries(keys.split(' ').map(k=>[snake(k),v[k]]));
const ops=(env,kind)=>env.batch.operations.filter(o=>o.kind===kind);
async function expectedPersistence(pool,f,n){
  const e=f.envelopes, fresh=e.at(-1), counts=[];
  const count=(evidenceInserted,evidenceRepeated,vehiclesUpserted=0,alertsChanged=0,quarantined=0)=>
    ({ok:{evidenceInserted,evidenceRepeated,vehiclesUpserted,alertsChanged,quarantined}});
  counts.push(count(3*n,0),count(n,0,n),count(0,0),
    count(3*n,0),count(0,n,n),count(0,0),
    count(3*n,0),count(0,n,n),count(0,0),
    count(0,0,0,1),count(0,0,0,0,1),
    count(0,3*n),count(0,n,n),count(0,0,0,1),{error:true},count(3*n,0));
  assert.equal(e.length,counts.length);
  const evidence=[...ops(e[0],'stop_evidence'),...ops(e[1],'stop_evidence'),...ops(e[3],'stop_evidence'),...ops(e[6],'stop_evidence'),...ops(fresh,'stop_evidence')];
  const latest=[...ops(e[1],'stop_evidence'),...ops(fresh,'stop_evidence')];
  assert.equal(evidence.length,13*n);assert.equal(latest.length,4*n);
  const pollIndices=[0,1,2,3,4,5,6,7,8,9,10,e.length-1];
  const polls=pollIndices.map(i=>({...row(e[i].poll,'capturedAt idempotencyKey feedKind startedAt completedAt feedHeaderTimestamp httpStatus resultClass responseBytes entityTotal matchedMadridCount nonMadridCount unmatchedCount invalidCount responseDurationMs errorCode'),
    evidence_changed_count:counts[i].ok.evidenceInserted,evidence_repeated_count:counts[i].ok.evidenceRepeated}));
  const vehicles=ops(e[7],'vehicle_state').map(o=>row(o,'stateKey feedVersionId sourceTripId serviceDate startTime lineId branchId servicePatternId vehicleId entityId latitude longitude bearing speed currentStopSequence currentStopId currentStationId currentStatus latestStopDelay vehicleTimestamp feedHeaderTimestamp capturedAt shapeId projectionInput projectionConfidence contentChecksum'));
  const bits=(value,size)=>{if(value==null)return null;const b=Buffer.alloc(size);if(size===8)b.writeDoubleBE(value);else b.writeFloatBE(value);return b.toString('hex');};
  const vehicleBits=vehicles.map(v=>[v.state_key,bits(v.latitude,8),bits(v.longitude,8),bits(v.bearing,4),bits(v.speed,4),bits(v.projection_confidence,4)])
    .sort((a,b)=>a[0]<b[0]?-1:a[0]>b[0]?1:0);
  const alerts=ops(e[9],'service_alert');
  assert.equal(alerts.length,1);
  const targets=alerts.flatMap(a=>a.targets.map(t=>({...row({...t,sourceAlertId:a.sourceAlertId},'sourceAlertId feedVersionId routeId lineId stopId stationId tripId'),target_order:t.order})));
  const quarantine=ops(e[10],'quarantine').map(o=>row(o,'capturedAt idempotencyKey feedKind feedHeaderTimestamp entityId tripId routeId stopId reasonCode diagnosticFields'));
  assert.equal(quarantine.length,1);
  const payloads=pollIndices.filter(i=>e[i].batch.filteredEntities.length>0).map(i=>{
    const batch=e[i].batch,plain=payload(batch),content_checksum=checksum(plain);
    return {captured_at:batch.capturedAt,idempotency_key:checksum([batch.feedKind,batch.capturedAt,content_checksum]),feed_kind:batch.feedKind,
      feed_header_timestamp:batch.headerTimestamp,content_checksum,codec_version:'madrid-json-gzip-v1',
      uncompressed_bytes:Buffer.byteLength(plain),entity_count:batch.filteredEntities.length,plain};
  });
  const expectedPayloads=await rowsAsJson(pool,'ingest.filtered_payload',payloads,'captured_at,idempotency_key',['id','compressed_payload']);
  const plainByKey=new Map(payloads.map(p=>[p.idempotency_key,p.plain]));
  for(const p of expectedPayloads)p.compressed_payload=plainByKey.get(p.idempotency_key);
  return {counts,
    evidence:await rowsAsJson(pool,'ingest.stop_evidence',evidence.map(evidenceRow),'captured_at,idempotency_key',['id']),
    state:await rowsAsJson(pool,'ingest.evidence_state',latest.map(stateRow),'evidence_key'),
    polls:await rowsAsJson(pool,'ingest.poll_run',polls,'captured_at,idempotency_key',['id','persistence_duration_ms']),
    vehicles:await rowsAsJson(pool,'ingest.live_vehicle_state',vehicles,'state_key'),vehicleBits,
    alerts:await rowsAsJson(pool,'ingest.service_alert',alerts.map(a=>({...row(a,'sourceAlertId feedHeaderTimestamp capturedAt activePeriods cause effect headerText descriptionText url contentChecksum'),is_active:true})),'source_alert_id',['updated_at']),
    targets:await rowsAsJson(pool,'ingest.service_alert_target',targets,'source_alert_id,target_order'),
    quarantine:await rowsAsJson(pool,'ingest.quarantined_entity',quarantine,'captured_at,idempotency_key',['id']),
    payloads:expectedPayloads
  };
}
function unpack(result){
  for(const p of result.payloads){
    const plain=gunzipSync(Buffer.from(p.compressed_payload.slice(2),'hex')).toString('utf8');
    assert.equal(Buffer.byteLength(plain),p.uncompressed_bytes);
    assert.equal(checksum(plain),p.content_checksum);
    p.compressed_payload=plain;
  }
  return result;
}
function makeFixture(dir,date,n){
  const running=prepareFeeds({date,scenario:'running',trains:n,count:3}),night=prepareFeeds({date,scenario:'night-alerts',count:1});
  const specs=[];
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
    specs.push({kind,bytes});
  }
  specs.push({kind:'service_alerts',bytes:night.feeds[0].service_alerts});
  // Capture an independently malformed Madrid entity.
  const stamp=running.start/1000+360;
  const malformed=pb.FeedMessage.encode({header:{gtfsRealtimeVersion:'2.0',timestamp:stamp},entity:[{id:'bad',tripUpdate:{trip:{routeId:'10T0001C1'}}}]}).finish();
  specs.push({kind:'trip_updates',bytes:malformed});
  const batches=envelopes(join(dir,'persist-'+n),date,specs);
  // Replay old polls and changed content; state and raw rows must remain identical.
  batches.push(batches[0],batches[1],batches[9]);
  const fresh=structuredClone(batches[0]),at=new Date(running.start+480000).toISOString();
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
  batches.push({...fresh,poll:{...fresh.poll,responseBytes:-1},expectError:true},fresh);
  return {envelopes:batches};
}
async function verifyCommittedReplay(pool,date,dir){
  const spoolPath=join(dir,'commit-gap.sqlite'),control=join(dir,'commit-gap.json');
  const workload=prepareFeeds({date,scenario:'running',trains:12,count:3});
  // Use recent capture times even when CI starts late in the UTC day.
  const build=(kind,bytes)=>envelopes(join(dir,'replay-input'),date,[{kind,bytes}])[0];
  const env=build('trip_updates',workload.feeds[0].trip_updates);
  enqueueNative(env);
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
  assert.deepEqual(drain(false),{replayed:0,pending:0,dropped:0});
  console.log('ACTUAL COMMIT / ACK GAP CONTRACT OK');
  // Fresh native processes must recover both committed and uncommitted SQLite entries.
  function enqueueNative(envelope){
    writeFileSync(control,JSON.stringify({maxBytes:64*1024*1024,maxBacklogMs:48*3600*1000,commands:[{op:'enqueue',envelope},{op:'stats'}]}));
    const r=spawnSync(binary,['spool',control,'1',spoolPath],{encoding:'utf8',timeout:120000});
    assert.equal(r.status,0,r.error?.message??r.stderr);
    const [queued,stats]=JSON.parse(r.stdout).result;
    assert.equal(queued.stored,true);assert.equal(stats.pendingCount,1);assert.equal(stats.droppedCount,0);

  }
  function replayNative(){assert.deepEqual(drain(false),{replayed:1,pending:0,dropped:0});}
  enqueueNative(build('trip_updates',workload.feeds[1].trip_updates));
  assert.deepEqual(drain(true),{replayed:0,pending:1,dropped:0});
  const nativeCommitted=await snapshot();assert.equal(nativeCommitted.polls.length,2);
  replayNative();assert.deepEqual(await snapshot(),nativeCommitted,'native replay must be idempotent after commit');
  // A not-yet-committed native record must survive restart.
  enqueueNative(build('trip_updates',workload.feeds[2].trip_updates));
  replayNative();const recovered=await snapshot();assert.equal(recovered.polls.length,3);
  assert.ok(recovered.evidence.length>nativeCommitted.evidence.length);
  assert.deepEqual(drain(false),{replayed:0,pending:0,dropped:0});
  assert.deepEqual(await snapshot(),recovered);
  // Vehicle and alert payloads have distinct nested property order contracts.
  const night=prepareFeeds({date,scenario:'night-alerts',count:1});
  for(const [kind,bytes] of [['vehicle_positions',workload.feeds[0].vehicle_positions],['service_alerts',night.feeds[0].service_alerts]]){
    const e=build(kind,bytes);
    assert.ok(e.batch.filteredEntities.length>0,kind);
    const before=await snapshot();
    enqueueNative(e);
    assert.deepEqual(drain(true),{replayed:0,pending:1,dropped:0});
    const after=await snapshot();
    assert.equal(after.polls.length,before.polls.length+1);
    assert.equal(after.payloads.length,before.payloads.length+1);
    replayNative();assert.deepEqual(await snapshot(),after,kind+' replay must not insert duplicate filtered payloads');
  }
  console.log('NATIVE SQLITE RESTART WITH COMMITTED AND UNCOMMITTED RECORDS OK (ALL FEED TYPES)');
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
      const f=makeFixture(dir,date,n);
      const expected=await expectedPersistence(pool,f,n);
      const result=unpack(audit('persist',join(output,'fixture-'+n+'.json'),f));
      assert.deepEqual(result,expected,'complete persistence contract '+n);
      // The failing envelope must be fully rolled back, including its payload
      // and evidence state, so the valid retry inserts the expected revision.
      for(const sql of Object.values(snapshots))assert.deepEqual(JSON.parse(Object.values((await pool.query(sql)).rows[0])[0]),[]);
      data.push({trains:n,counts:result.counts,evidenceRows:result.evidence.length,payloadRows:result.payloads.length});
      console.log('FULL POLL PERSISTENCE CONTRACT OK '+n);
    }
    writeFileSync(join(output,'report.json'),JSON.stringify(data,null,2));
    await verifyCommittedReplay(pool,date,dir);
  }finally{await pool.end();await admin.end();await rm(dir,{recursive:true,force:true});}
}
await report();
