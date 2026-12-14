import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { resolve,join } from 'node:path';
import { audit,checksum,evidenceRow } from './fixture-envelopes.mjs';
const output=resolve('rust-evidence-report');
export async function replayBenchmark(pool,baseOps){
  const client=await pool.connect();
  const journeys=[],fixtureRows=[];
  try{
    await client.query('BEGIN');
    // 45 updates x 3 stops exceed one 128-row page per journey.
    for(let i=0;i<45;i++){
      const pending=[];
      for(const src of baseOps){
        const capturedAt=new Date(Date.parse(src.capturedAt)+i*1000).toISOString();
        const op={...src,capturedAt,sourceTimestamp:Math.floor(Date.parse(capturedAt)/1000),arrivalDelay:i-20,
          startDateSource:i%3===0?'inferred':'provided',
          matchingMethod:i%5===0?'active-unique-fallback':'active-exact-trip'};
        op.evidenceChecksum=checksum({evidenceKey:op.evidenceKey,arrivalTime:op.arrivalTime??null,arrivalDelay:op.arrivalDelay,tripRelationship:op.tripRelationship,stopRelationship:op.stopRelationship,classification:op.classification});
        op.idempotencyKey=checksum([op.evidenceKey,op.evidenceChecksum,capturedAt]);
        pending.push(evidenceRow(op));
      }
      // Seed the database directly; replay does not test the evidence writer.
      const columns=Object.keys(pending[0]).filter(k=>pending[0][k]!==undefined).join(',');
      const inserted=await client.query('INSERT INTO ingest.stop_evidence ('+columns+') SELECT '+columns+' FROM jsonb_populate_recordset(NULL::ingest.stop_evidence,$1::jsonb)',[JSON.stringify(pending)]);
      assert.equal(inserted.rowCount,baseOps.length);
      fixtureRows.push(...pending);
    }
    await client.query('COMMIT');
    const groups=new Map();
    for(const op of baseOps){const args=[op.feedVersionId,op.sourceTripId,op.serviceDate,op.startTime??null],k=JSON.stringify(args);
      if(!groups.has(k))groups.set(k,{args,stops:[]});
      groups.get(k).stops.push([op.stopSequence,Date.parse(op.capturedAt)+op.stopSequence*60000]);
    }
    for(const j of groups.values()){j.stops.sort((a,b)=>a[0]-b[0]);journeys.push(j);}
  }finally{client.release();}
  const expected=[];
  for(const j of journeys){
    const rows=fixtureRows.filter(x=>x.source_trip_id===j.args[1]);
    assert.equal(rows.length,135);
    const db=(await pool.query("SELECT id::text,captured_at::text,ingest.sha256_to_hex(idempotency_key) AS key FROM ingest.stop_evidence WHERE feed_version_id=$1 AND source_trip_id=$2 AND service_date=$3::date AND start_time IS NOT DISTINCT FROM $4 ORDER BY captured_at,id",j.args)).rows;
    assert.equal(db.length,135);
    assert.deepEqual(db.map(x=>x.key),rows.map(x=>x.idempotency_key.slice(2)));
    const states=j.stops.map(([stopSequence,scheduledArrivalAt])=>{
      const first=rows.find(x=>x.stop_sequence===stopSequence);
      const last=rows.findLast(x=>x.stop_sequence===stopSequence);
      assert.equal(last.renfe_arrival_delay,24);
      return {stopSequence,scheduledArrivalAt,renfeArrivalAt:null,providedDelay:24,derivedDelay:null,discrepancy:null,
        firstPresenceAt:null,selectedDelay:24,selectedDelaySource:'provided_delay',status:'reported_only',
        firstCapturedAt:Date.parse(first.captured_at),selectedCapturedAt:Date.parse(last.captured_at),
        selectedSourceAt:last.source_timestamp*1000,selectedIdempotencyKey:last.idempotency_key.slice(2),
        stopRelationship:'SCHEDULED',selectedSignature:JSON.stringify([null,24,'SCHEDULED'])};
    });
    expected.push({states,counts:{stale:0,duplicate:0},unresolved:0,canceled:false,
      cursor:[db.at(-1).captured_at,db.at(-1).id],firstId:db[0].key,lastId:db.at(-1).key,
      provenance:{startDateSource:'provided',matchingMethod:'active-exact-trip',matchingVersion:'madrid-v1',matchingConfidence:1},pages:2});
  }
  const result=audit('replay',join(output,'replay-fixture.json'),{journeys});
  assert.deepEqual(result,expected,'complete paged replay contract');
  const altered=structuredClone(journeys[0]);altered.stops[0][1]+=1000;
  const repeated=[...journeys,...journeys,...journeys,altered,altered];
  const changed=structuredClone(expected[0]);changed.states[0].scheduledArrivalAt+=1000;
  const cached=x=>({...x,pages:0});
  const cpExpected=[...expected,...expected.map(cached),...expected.map(cached),changed,cached(changed)];
  const checkpoint=audit('replay-checkpoint',join(output,'checkpoint-fixture.json'),{journeys:repeated});
  assert.deepEqual(checkpoint,cpExpected,'checkpoint reuse and topology invalidation contract');
  writeFileSync(join(output,'replay-report.json'),JSON.stringify({journeys:journeys.length,pages:result.map(x=>x.pages),checkpointPages:checkpoint.map(x=>x.pages)},null,2));
  console.log('PAGED REPLAY AND CHECKPOINT CONTRACT OK '+journeys.length+' journeys');
}
