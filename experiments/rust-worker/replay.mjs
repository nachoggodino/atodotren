import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync,writeFileSync,readFileSync,appendFileSync } from 'node:fs';
import { resolve,join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { workerPool } from '../../tests/helpers/resource-audit-workload.mjs';
import { checksum } from '../../packages/gtfs-realtime/dist/index.js';
import { acceptEvidence,insertEvidenceBatch,EVIDENCE_BATCH_SIZE } from '../../packages/gtfs-realtime/dist/evidence-writer.js';
import { replayEvidencePages } from '../../packages/canonical-journeys/dist/checkpoint.js';
import { metadataProvenance } from '../../packages/canonical-journeys/dist/evidence-replay.js';
const output=resolve('rust-evidence-report'),binary=resolve('experiments/rust-worker/lab/target/release/atodotren-rust-lab');
async function runTs(f){
  const pool=workerPool(),client=await pool.connect();
  try{
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await client.query('LOCK TABLE ingest.stop_evidence IN ACCESS SHARE MODE');
    const out=[];
    for(const j of f.journeys){
      let pages=0;
      const proxy={query:(sql,args)=>{pages++;return client.query(sql,args);}};
      const r=await replayEvidencePages(proxy,j.args,j.stops.map(([stop_sequence,at])=>({stop_sequence,scheduled_arrival_at:new Date(at)})));
      out.push({states:[...r.states.values()].map(s=>Object.fromEntries(Object.entries(s).map(([k,v])=>[k,v instanceof Date?v.getTime():v]))),counts:r.counts,unresolved:r.unresolved,canceled:r.canceled,cursor:r.cursor,firstId:r.metadata.first?.idempotency_key??null,lastId:r.metadata.last?.idempotency_key??null,provenance:r.metadata.winner===undefined?null:metadataProvenance(r.metadata),pages});
    }
    await client.query('ROLLBACK');return out;
  }finally{client.release();await pool.end();}
}
function sample(v,file,tag){
  const time=join(output,tag+'.time');
  const args=v==='rust'?[binary,'replay',file,'1']:[process.execPath,resolve('experiments/rust-worker/replay.mjs'),'child',file];
  const r=spawnSync('/usr/bin/time',['-f','%U %S %M %e','-o',time,...args],{encoding:'utf8',timeout:240000,maxBuffer:64*1024*1024});
  assert.equal(r.status,0,r.error?.message??r.stderr);
  const {result,workMs}=JSON.parse(r.stdout),[u,s,rss,wall]=readFileSync(time,'utf8').trim().split(/\s+/).map(Number);
  return {result,workMs,cpuMs:(u+s)*1000,rssMiB:rss/1024,wall};
}
export async function replayBenchmark(pool,baseOps){
  const client=await pool.connect();
  const journeys=[];
  try{
    await client.query('BEGIN');
    // 45 updates x 3 stops exceed one 128-row page per journey.
    for(let i=0;i<45;i++){
      let pending=[];
      for(const src of baseOps){
        const capturedAt=new Date(Date.parse(src.capturedAt)+i*1000).toISOString();
        const op={...src,capturedAt,sourceTimestamp:Math.floor(Date.parse(capturedAt)/1000),arrivalDelay:i-20,
          startDateSource:i%3===0?'inferred':'provided',
          matchingMethod:i%5===0?'active-unique-fallback':'active-exact-trip'};
        op.evidenceChecksum=checksum({evidenceKey:op.evidenceKey,arrivalTime:op.arrivalTime??null,arrivalDelay:op.arrivalDelay,tripRelationship:op.tripRelationship,stopRelationship:op.stopRelationship,classification:op.classification});
        op.idempotencyKey=checksum([op.evidenceKey,op.evidenceChecksum,capturedAt]);
        if(await acceptEvidence(client,op)){pending.push(op);if(pending.length===EVIDENCE_BATCH_SIZE){await insertEvidenceBatch(client,pending);pending=[];}}
      }
      await insertEvidenceBatch(client,pending);
    }
    await client.query('COMMIT');
    const groups=new Map();
    for(const op of baseOps){const args=[op.feedVersionId,op.sourceTripId,op.serviceDate,op.startTime??null],k=JSON.stringify(args);
      if(!groups.has(k))groups.set(k,{args,stops:[]});
      groups.get(k).stops.push([op.stopSequence,Date.parse(op.capturedAt)+op.stopSequence*60000]);
    }
    for(const j of groups.values()){j.stops.sort((a,b)=>a[0]-b[0]);journeys.push(j);}
  }finally{client.release();}
  const file=join(output,'replay-fixture.json');writeFileSync(file,JSON.stringify({journeys}));
  let expected;const data=[];
  for(let i=0;i<3;i++)for(const v of (i%2===0?['ts','rust']:['rust','ts'])){
    const {result,...m}=sample(v,file,'replay-'+i+'-'+v);
    if(expected===undefined)expected=result;
    assert.deepEqual(result,expected,'paged canonical replay parity '+v);
    assert.ok(result.every(x=>x.pages>=2));
    data.push({v,...m});
  }
  const lines=['# Native canonical keyset replay','','| Runtime | CPU ms | Peak RSS MiB | Work ms |','|---|---:|---:|---:|'];
  for(const v of ['ts','rust']){const xs=data.filter(x=>x.v===v),med=k=>xs.map(x=>x[k]).sort((a,b)=>a-b)[1];lines.push('| '+[v,med('cpuMs').toFixed(0),med('rssMiB').toFixed(2),med('workMs').toFixed(2)].join(' | ')+' |');}
  const md=lines.join('\n')+'\n';
  writeFileSync(join(output,'replay-report.md'),md);writeFileSync(join(output,'replay-report.json'),JSON.stringify(data,null,2));
  if(process.env.GITHUB_STEP_SUMMARY)appendFileSync(process.env.GITHUB_STEP_SUMMARY,md);
  console.log('REAL SCHEMA PAGED REPLAY PARITY OK '+journeys.length+' journeys');console.log(md);
}
if(resolve(process.argv[1])===resolve('experiments/rust-worker/replay.mjs')&&process.argv[2]==='child'){
  const f=JSON.parse(readFileSync(process.argv[3],'utf8')),start=performance.now(),result=await runTs(f);
  console.log(JSON.stringify({workMs:performance.now()-start,result}));
}
