import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync,writeFileSync } from 'node:fs';
import { mkdtemp,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve,join } from 'node:path';
import { prepareDatabase,workerPool,importFixture,prepareFeeds } from '../../tests/helpers/resource-audit-workload.mjs';
import { envelopes, evidenceKey, evidenceRow, stateRow, rowsAsJson } from './fixture-envelopes.mjs';
import { closureBenchmark } from './closure.mjs';
import { canonicalStopsBenchmark } from './canonical-stops.mjs';
import { replayBenchmark } from './replay.mjs';
const output=resolve('rust-evidence-report'),binary=resolve('crates/worker-native/target/release/atodotren-native');
// The scenario supplies three distinct revisions per key, then stale and
// duplicate deliveries. Expected rows are derived from those inputs without
// executing a second persistence implementation. PostgreSQL only formats types.
async function expectedEvidence(pool,batches,n){
  const all=batches.slice(0,3).flat();
  assert.equal(new Set(batches[0].map(evidenceKey)).size,n*3);
  assert.deepEqual(batches.slice(1,3).map(batch=>batch.map(evidenceKey)),[batches[0].map(evidenceKey),batches[0].map(evidenceKey)]);
  for(let i=1;i<3;i++)for(let j=0;j<batches[i].length;j++){
    assert.notEqual(batches[i][j].evidenceChecksum,batches[i-1][j].evidenceChecksum);
    assert.ok(batches[i][j].capturedAt>batches[i-1][j].capturedAt);
  }
  const evidence=await rowsAsJson(pool,'ingest.stop_evidence',all.map(evidenceRow),'captured_at,idempotency_key',['id']);
  const state=await rowsAsJson(pool,'ingest.evidence_state',batches[2].map(stateRow),'evidence_key');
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
      const batches=envelopes(join(dir,'evidence-'+n),date,workload.feeds.map(feed=>({kind:'trip_updates',bytes:feed.trip_updates})))
        .map(e=>e.batch.operations.filter(x=>x.kind==='stop_evidence'));
      assert.ok(batches.every(ops=>ops.length===n*3));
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
