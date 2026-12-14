import assert from 'node:assert/strict';
import { checksum, decodeFeed, loadStaticMatchIndex, normalizeFeed, persistBatch } from '@atodotren/gtfs-realtime';
import { cycleMs } from './database-transfer-workload.mjs';

// A small deterministic test-only fixture for historical schemas and simulated
// partition clocks. Not a service, HTTP poller, spool writer or fallback runtime.
export async function seedLegacyHistory({pool,label,workload}){
  assert.match((await pool.query('SELECT current_database() AS name')).rows[0].name,/^atodotren_audit(?:_upgrade)?$/);
  let polls=0,matchedMadrid=0,evidenceInserted=0,evidenceRepeated=0;
  for(const [cycle,feeds] of workload.feeds.entries()){
    const capturedAt=new Date(workload.start+cycle*cycleMs);
    const date=capturedAt.toISOString().slice(0,10),stamp=capturedAt.toISOString();
    for(const [kind,bytes] of Object.entries(feeds)){
      if(kind==='service_alerts'&&cycle%2!==0)continue;
      const feed=decodeFeed(bytes,kind);
      const descriptors=feed.entities.flatMap(e=>e.kind==='alert'?e.targets.flatMap(t=>t.trip?[t.trip]:[]):[e.trip]);
      const routes=feed.entities.flatMap(e=>e.kind==='alert'?e.targets.flatMap(t=>t.routeId?[t.routeId]:[]):[]);
      const stops=feed.entities.flatMap(e=>e.kind==='alert'?e.targets.flatMap(t=>t.stopId?[t.stopId]:[]):[]);
      const index=await loadStaticMatchIndex(pool,descriptors,routes,stops,[date]);
      const batch=normalizeFeed(feed,capturedAt,index);
      assert.equal(batch.invalidCount,0,label);assert.equal(batch.unmatchedCount,0,label);
      const poll={feedKind:kind,capturedAt:stamp,startedAt:stamp,completedAt:stamp,
        feedHeaderTimestamp:feed.headerTimestamp,httpStatus:200,resultClass:'success',
        responseBytes:bytes.length,entityTotal:feed.entityTotal,matchedMadridCount:batch.matchedMadridCount,
        nonMadridCount:batch.nonMadridCount,unmatchedCount:batch.unmatchedCount,invalidCount:batch.invalidCount,
        responseDurationMs:0,persistenceDurationMs:0};
      poll.idempotencyKey=checksum(poll);
      const report=await persistBatch(pool,poll,batch);
      polls++;matchedMadrid+=batch.matchedMadridCount;evidenceInserted+=report.evidenceInserted;evidenceRepeated+=report.evidenceRepeated;
    }
  }
  assert.equal(polls,workload.count*2+Math.ceil(workload.count/2));
  assert.equal(matchedMadrid,workload.scenario==='running'?workload.count*2*workload.trains:workload.scenario==='night-alerts'?Math.ceil(workload.count/2):0);
  if(workload.scenario==='running')assert.ok(evidenceInserted>0);
  return {cyclesAttempted:workload.count,successfulCycles:workload.count,postgresPersistedFeeds:polls,spooledFeeds:0,replayedFeeds:0,matchedMadrid,evidenceInserted,evidenceRepeated,invalid:0,unmatched:0};
}
