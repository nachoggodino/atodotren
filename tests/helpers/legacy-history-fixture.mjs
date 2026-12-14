import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { nativeAudit } from './native-history-fixture.mjs';
import { auditDatabaseUrl } from './resource-audit-workload.mjs';
import { envelopes,checksum,evidenceRow,stateRow,payload,row,bytea } from '../../experiments/rust-worker/fixture-envelopes.mjs';

// The historical schema and simulated-clock study need precisely one immutable
// running snapshot per day. Insert those rows, not a second ingest runtime.
// PostgreSQL itself enforces the historical or current physical column types.
async function insertRows(client,relation,rows){
  if(rows.length===0)return;
  const columns=Object.keys(rows[0]).join(',');
  const inserted=await client.query('INSERT INTO '+relation+' ('+columns+') SELECT '+columns+
    ' FROM jsonb_populate_recordset(NULL::'+relation+',$1::jsonb)',[JSON.stringify(rows)]);
  assert.equal(inserted.rowCount,rows.length,relation);
}
export async function seedLegacyHistory({pool,directory,label,workload}){
  const database=(await pool.query('SELECT current_database() AS name')).rows[0].name;
  assert.match(database,/^atodotren_audit(?:_upgrade)?$/);
  assert.equal(workload.scenario,'running');
  assert.equal(workload.count,1);
  assert.equal(workload.feeds.length,1);
  const date=new Date(workload.start).toISOString().slice(0,10);
  const dir=await mkdtemp(join(directory,'history-'+label+'-'));
  try{
    const descriptors=Array.from({length:workload.trains},(_,i)=>({
      tripId:'10TRIP-METER-'+String(320+i).padStart(4,'0'),routeId:'10T0001C1',
      startDate:date.replaceAll('-',''),scheduleRelationship:'SCHEDULED'
    }));
    const [{index,fallback}]=await nativeAudit(auditDatabaseUrl('TEST_WORKER_DATABASE_URL',database),dir,'static-index',{
      requests:[{now:0,descriptors,inferenceDates:[date]}]
    });
    assert.equal(fallback,false);
    assert.equal(index.candidates.length,workload.trains);
    const specs=Object.entries(workload.feeds[0]).map(([kind,bytes])=>({kind,bytes}));
    const fixture=envelopes(dir,date,specs,index);
    assert.deepEqual(fixture.map(e=>e.batch.matchedMadridCount),[workload.trains,workload.trains,0]);
    assert.ok(fixture.every(e=>e.batch.invalidCount===0&&e.batch.unmatchedCount===0));
    const identity=(await pool.query("SELECT pg_typeof(ingest.sha256_from_hex(repeat('0',64)))::text AS kind")).rows[0].kind;
    assert.ok(identity==='text'||identity==='bytea');
    const historical=identity==='text';
    const client=await pool.connect();
    let evidenceInserted=0;
    try{
      await client.query('BEGIN');
      await client.query('SELECT ingest.ensure_realtime_partitions($1::date)',[date]);
      for(const {poll,batch} of fixture){
        const evidence=batch.operations.filter(o=>o.kind==='stop_evidence');
        const vehicles=batch.operations.filter(o=>o.kind==='vehicle_state');
        assert.equal(evidence.length+vehicles.length,batch.operations.length);
        const expectedEvidence=batch.feedKind==='trip_updates'?3*workload.trains:batch.feedKind==='vehicle_positions'?workload.trains:0;
        assert.equal(evidence.length,expectedEvidence);
        assert.equal(vehicles.length,batch.feedKind==='vehicle_positions'?workload.trains:0);
        const raw=evidence.map(o=>historical?{...evidenceRow(o),idempotency_key:o.idempotencyKey,
          evidence_key:o.evidenceKey,evidence_checksum:o.evidenceChecksum}:evidenceRow(o));
        const states=evidence.map(o=>historical?{...stateRow(o),evidence_key:o.evidenceKey,
          evidence_checksum:o.evidenceChecksum,last_idempotency_key:o.idempotencyKey}:stateRow(o));
        await insertRows(client,'ingest.stop_evidence',raw);
        await insertRows(client,'ingest.evidence_state',states);
        await insertRows(client,'ingest.live_vehicle_state',vehicles.map(o=>row(o,'stateKey feedVersionId sourceTripId serviceDate startTime lineId branchId servicePatternId vehicleId entityId latitude longitude bearing speed currentStopSequence currentStopId currentStationId currentStatus latestStopDelay vehicleTimestamp feedHeaderTimestamp capturedAt shapeId projectionInput projectionConfidence contentChecksum')));
        if(batch.filteredEntities.length){
          const plain=payload(batch),content_checksum=checksum(plain);
          await insertRows(client,'ingest.filtered_payload',[{
            captured_at:batch.capturedAt,idempotency_key:checksum([batch.feedKind,batch.capturedAt,content_checksum]),
            feed_kind:batch.feedKind,feed_header_timestamp:batch.headerTimestamp,content_checksum,
            codec_version:'madrid-json-gzip-v1',compressed_payload:bytea(gzipSync(plain,{level:6}).toString('hex')),
            uncompressed_bytes:Buffer.byteLength(plain),entity_count:batch.filteredEntities.length
          }]);
        }
        const {idempotencyKey:unused,...original}=poll;
        void unused;
        original.responseDurationMs=0;
        await insertRows(client,'ingest.poll_run',[{
          ...row({...original,idempotencyKey:checksum(original)},'capturedAt idempotencyKey feedKind startedAt completedAt feedHeaderTimestamp httpStatus resultClass responseBytes entityTotal matchedMadridCount nonMadridCount unmatchedCount invalidCount responseDurationMs persistenceDurationMs'),
          evidence_changed_count:evidence.length,evidence_repeated_count:0
        }]);
        evidenceInserted+=evidence.length;
      }
      assert.equal(evidenceInserted,4*workload.trains);
      await client.query('COMMIT');
    }catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}
    return {cyclesAttempted:1,successfulCycles:1,postgresPersistedFeeds:3,spooledFeeds:0,replayedFeeds:0,
      matchedMadrid:2*workload.trains,evidenceInserted,evidenceRepeated:0,invalid:0,unmatched:0};
  }finally{await rm(dir,{recursive:true,force:true});}
}
