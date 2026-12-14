import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync,writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { mkdtemp,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve,join } from 'node:path';
import { prepareDatabase,workerPool,importFixture,prepareFeeds } from '../../tests/helpers/resource-audit-workload.mjs';
import { decodeFeed,normalizeFeed,loadStaticMatchIndex } from '../../packages/gtfs-realtime/dist/index.js';
import { closureBenchmark } from './closure.mjs';
import { canonicalStopsBenchmark } from './canonical-stops.mjs';
import { replayBenchmark } from './replay.mjs';
const output=resolve('rust-evidence-report'),binary=resolve('crates/worker-native/target/release/atodotren-native');
// The scenario supplies three distinct revisions per key, then stale and
// duplicate deliveries. Expected rows are derived from those inputs without
// executing a second persistence implementation. PostgreSQL only formats types.
async function expectedEvidence(pool,batches,n){
  const bytea=hex=>'\\x'+hex;
  const evidenceKey=op=>bytea(createHash('sha256').update(op.evidenceKey).digest('hex'));
  const all=batches.slice(0,3).flat();
  assert.equal(new Set(batches[0].map(evidenceKey)).size,n*3);
  assert.deepEqual(batches.slice(1,3).map(batch=>batch.map(evidenceKey)),[batches[0].map(evidenceKey),batches[0].map(evidenceKey)]);
  for(let i=1;i<3;i++)for(let j=0;j<batches[i].length;j++){
    assert.notEqual(batches[i][j].evidenceChecksum,batches[i-1][j].evidenceChecksum);
    assert.ok(batches[i][j].capturedAt>batches[i-1][j].capturedAt);
  }
  const raw=all.map(op=>({
    captured_at:op.capturedAt,idempotency_key:bytea(op.idempotencyKey),evidence_key:evidenceKey(op),
    evidence_checksum:bytea(op.evidenceChecksum),feed_kind:op.feedKind,feed_version_id:op.feedVersionId,
    source_trip_id:op.sourceTripId,service_date:op.serviceDate,start_time:op.startTime,
    start_date_source:op.startDateSource,stop_id:op.stopId,stop_sequence:op.stopSequence,station_id:op.stationId,
    renfe_arrival_time:op.arrivalTime,renfe_arrival_delay:op.arrivalDelay,trip_relationship:op.tripRelationship,
    stop_relationship:op.stopRelationship,source_timestamp:op.sourceTimestamp,matching_method:op.matchingMethod,
    matching_version:op.matchingVersion,evidence_classification:op.classification
  }));
  const latest=batches[2].map(op=>({evidence_key:evidenceKey(op),evidence_checksum:bytea(op.evidenceChecksum),
    last_idempotency_key:bytea(op.idempotencyKey),updated_at:op.capturedAt}));
  const evidence=JSON.parse((await pool.query("SELECT jsonb_agg(to_jsonb(e)-'id' ORDER BY captured_at,idempotency_key)::text AS snapshot FROM jsonb_populate_recordset(NULL::ingest.stop_evidence,$1::jsonb) e",[JSON.stringify(raw)])).rows[0].snapshot);
  const state=JSON.parse((await pool.query("SELECT jsonb_agg(to_jsonb(e) ORDER BY evidence_key)::text AS snapshot FROM jsonb_populate_recordset(NULL::ingest.evidence_state,$1::jsonb) e",[JSON.stringify(latest)])).rows[0].snapshot);
  const counts=[...Array.from({length:3},()=>({inserted:n*3,repeated:0})),...Array.from({length:2},()=>({inserted:0,repeated:n*3})),{inserted:0,repeated:n*6}];
  return {counts,evidence,state};
}
async function report(){
  mkdirSync(output,{recursive:true});
  const admin=await prepareDatabase(),pool=workerPool(),dir=await mkdtemp(join(tmpdir(),'rust-evidence-'));
  const data=[];
  try{
    await importFixture(pool,dir);
    const date=(await admin.query('SELECT current_date::text AS date')).rows[0].date;
    await pool.query('SELECT ingest.ensure_realtime_partitions($1::date)',[date]);
    let replayOps;
    for(const n of [12,120]){
      const workload=prepareFeeds({date,scenario:'running',trains:n,count:3});
      const batches=[];
      for(let cycle=0;cycle<workload.feeds.length;cycle++){
        const feed=decodeFeed(workload.feeds[cycle].trip_updates,'trip_updates');
        const index=await loadStaticMatchIndex(pool,feed.entities.map(e=>e.trip),[],[],[date]);
        const batch=normalizeFeed(feed,new Date(feed.headerTimestamp*1000),index);
        const ops=batch.operations.filter(x=>x.kind==='stop_evidence');
        assert.equal(ops.length,n*3);batches.push(ops);
      }
      if(n===12)replayOps=batches[0];
      batches.push(batches[2],batches[0], [...batches[1],...batches[2]]);
      const file=join(output,'fixture-'+n+'.json');
      writeFileSync(file,JSON.stringify({batches}));
      const expected=await expectedEvidence(pool,batches,n);
      const run=spawnSync(binary,['evidence',file,'1'],{encoding:'utf8',timeout:240000,maxBuffer:64*1024*1024});
      assert.equal(run.status,0,run.error?.message??run.stderr);
      const {result}=JSON.parse(run.stdout);
      assert.deepEqual(result,expected,'complete evidence and state contract '+n);
      data.push({trains:n,counts:result.counts,evidenceRows:result.evidence.length,stateRows:result.state.length});
      assert.equal(Number((await admin.query('SELECT count(*) FROM ingest.stop_evidence')).rows[0].count),0);
      assert.equal(Number((await admin.query('SELECT count(*) FROM ingest.evidence_state')).rows[0].count),0);
      console.log('EVIDENCE WRITER CONTRACT OK '+n);
    }
    writeFileSync(join(output,'report.json'),JSON.stringify(data,null,2));
    await replayBenchmark(pool,replayOps);
    await canonicalStopsBenchmark(pool);
    await closureBenchmark(pool);
  }finally{await pool.end();await admin.end();await rm(dir,{recursive:true,force:true});}
}
await report();
