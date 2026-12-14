import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import GtfsRealtimeBindings from 'gtfs-realtime-bindings';

export const pb=GtfsRealtimeBindings.transit_realtime;
const binary=resolve('crates/worker-native/target/release/atodotren-native');
function canonical(v){
  if(v===null||typeof v!=='object')return JSON.stringify(v);
  if(Array.isArray(v))return '['+v.map(canonical).join(',')+']';
  return '{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+canonical(v[k])).join(',')+'}';
}
export const checksum=v=>createHash('sha256').update(canonical(v)).digest('hex');
export function audit(command,file,fixture,...args){
  writeFileSync(file,JSON.stringify(fixture));
  const run=spawnSync(binary,[command,file,'1',...args],{encoding:'utf8',timeout:240000,maxBuffer:128*1024*1024});
  assert.equal(run.status,0,run.error?.message??run.stderr);
  return JSON.parse(run.stdout).result;
}
// Fixture construction uses the already independently verified native decoder,
// static index and normalizer. Protobuf is only a fixture encoder/inspector.
export function envelopes(directory,date,specs,providedIndex){
  mkdirSync(directory,{recursive:true});
  const descriptors=[],routes=[],stops=[];
  const feeds=specs.map(({kind,bytes},i)=>{
    const message=pb.FeedMessage.decode(bytes);
    for(const entity of message.entity){
      const trip=entity.tripUpdate?.trip??entity.vehicle?.trip;
      if(trip?.tripId)descriptors.push({tripId:trip.tripId,routeId:trip.routeId,startDate:trip.startDate,scheduleRelationship:'SCHEDULED'});
      for(const target of entity.alert?.informedEntity??[]){
        if(target.routeId)routes.push(target.routeId);
        if(target.stopId)stops.push(target.stopId);
      }
    }
    const headerTimestamp=Number(message.header.timestamp),capturedAt=new Date(headerTimestamp*1000).toISOString();
    const file=i+'.pb';
    writeFileSync(join(directory,file),bytes);
    return {file,kind,capturedAt,headerTimestamp,entityTotal:message.entity.length,responseBytes:bytes.length};
  });
  let index=providedIndex;
  if(index===undefined){
    const [result]=audit('static-index',join(directory,'index.json'),{requests:[{now:0,descriptors,routes,stops,inferenceDates:[date]}]});
    assert.equal(result.fallback,false);
    index=result.index;
  }
  const normalized=audit('normalize',join(directory,'normalize.json'),{...index,feeds});
  assert.equal(normalized.length,feeds.length);
  return feeds.map((f,i)=>{
    const batch=normalized[i].ok;
    assert.ok(batch,JSON.stringify(normalized[i]));
    const {kind:feedKind,capturedAt,headerTimestamp:feedHeaderTimestamp,entityTotal,responseBytes}=f;
    const poll={feedKind,capturedAt,idempotencyKey:checksum([feedKind,capturedAt]),startedAt:capturedAt,completedAt:capturedAt,
      feedHeaderTimestamp,httpStatus:200,resultClass:'success',responseBytes,entityTotal,
      matchedMadridCount:batch.matchedMadridCount,nonMadridCount:batch.nonMadridCount,unmatchedCount:batch.unmatchedCount,
      invalidCount:batch.invalidCount,responseDurationMs:1,persistenceDurationMs:0};
    return {poll,batch};
  });
}
export const bytea=hex=>'\\x'+hex;
export const evidenceKey=op=>bytea(createHash('sha256').update(op.evidenceKey).digest('hex'));
export function evidenceRow(op){
  return {
    captured_at:op.capturedAt,idempotency_key:bytea(op.idempotencyKey),evidence_key:evidenceKey(op),
    evidence_checksum:bytea(op.evidenceChecksum),feed_kind:op.feedKind,feed_version_id:op.feedVersionId,
    source_trip_id:op.sourceTripId,service_date:op.serviceDate,start_time:op.startTime,
    start_date_source:op.startDateSource,stop_id:op.stopId,stop_sequence:op.stopSequence,station_id:op.stationId,
    renfe_arrival_time:op.arrivalTime,renfe_arrival_delay:op.arrivalDelay,trip_relationship:op.tripRelationship,
    stop_relationship:op.stopRelationship,source_timestamp:op.sourceTimestamp,matching_method:op.matchingMethod,
    matching_version:op.matchingVersion,evidence_classification:op.classification
  };
}
export function stateRow(op){
  return {evidence_key:evidenceKey(op),evidence_checksum:bytea(op.evidenceChecksum),
    last_idempotency_key:bytea(op.idempotencyKey),updated_at:op.capturedAt};
}
// Independent expected-row serialization. PostgreSQL casts the fixture values
// to the actual column types; it does not execute the persistence under test.
export async function rowsAsJson(pool,relation,rows,order,omit=[]){
  const projection=omit.reduce((s,k)=>s+"-'"+k+"'",'to_jsonb(e)');
  const sql="SELECT COALESCE(jsonb_agg("+projection+" ORDER BY "+order+"),'[]'::jsonb)::text AS snapshot FROM jsonb_populate_recordset(NULL::"+relation+",$1::jsonb) e";
  return JSON.parse((await pool.query(sql,[JSON.stringify(rows)])).rows[0].snapshot);
}

// Ordered fixture representation of the durable payload contract.
const pick=(v,keys)=>Object.fromEntries(keys.split(' ').filter(k=>Object.hasOwn(v,k)).map(k=>[k,v[k]]));
const trip=t=>pick(t,'tripId routeId startDate startTime scheduleRelationship');
export function payload(batch){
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
export const row=(v,keys)=>Object.fromEntries(keys.split(' ').map(k=>[snake(k),v[k]]));
