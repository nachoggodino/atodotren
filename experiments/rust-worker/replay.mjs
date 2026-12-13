import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync,writeFileSync,readFileSync,appendFileSync } from 'node:fs';
import { resolve,join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { workerPool } from '../../tests/helpers/resource-audit-workload.mjs';
import { checksum } from '../../packages/gtfs-realtime/dist/index.js';
import { acceptEvidence,insertEvidenceBatch,EVIDENCE_BATCH_SIZE } from '../../packages/gtfs-realtime/dist/evidence-writer.js';
import { replayEvidencePages,CanonicalCheckpointCache,topologySignature } from '../../packages/canonical-journeys/dist/checkpoint.js';
import { metadataProvenance } from '../../packages/canonical-journeys/dist/evidence-replay.js';
const output=resolve('rust-evidence-report'),binary=resolve('experiments/rust-worker/lab/target/release/atodotren-rust-lab');
async function runTs(f,checkpoint=false){
  const pool=workerPool(),client=await pool.connect();
  try{
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await client.query('LOCK TABLE ingest.stop_evidence IN ACCESS SHARE MODE');
    const out=[],cache=new CanonicalCheckpointCache();
    for(const j of f.journeys){
      let pages=0;
      const proxy={query:(sql,args)=>{pages++;return client.query(sql,args);}};
      const stops=j.stops.map(([stop_sequence,at])=>({stop_sequence,scheduled_arrival_at:new Date(at)})),topology=topologySignature(stops),key=JSON.stringify([...j.args,'canonical-v1']);
      const version=checkpoint?(await client.query("SELECT version::text,prefix_version::text,(SELECT string_agg(relid::oid::text||':'||pg_relation_filenode(relid)::text,',' ORDER BY relid::oid) FROM pg_partition_tree('ingest.stop_evidence') WHERE isleaf) AS partition_identity FROM ingest.journey_evidence_version WHERE service_date=$3::date AND feed_version_id=$1 AND source_trip_id=$2 AND start_time IS NOT DISTINCT FROM $4",j.args)).rows[0]:undefined;
      const previous=version===undefined?undefined:cache.get(key,version,topology);
      const r=await replayEvidencePages(proxy,j.args,stops,previous);
      if(version!==undefined)cache.remember(key,version,topology,r);
      out.push({states:[...r.states.values()].map(s=>Object.fromEntries(Object.entries(s).map(([k,v])=>[k,v instanceof Date?v.getTime():v]))),counts:r.counts,unresolved:r.unresolved,canceled:r.canceled,cursor:r.cursor,firstId:r.metadata.first?.idempotency_key??null,lastId:r.metadata.last?.idempotency_key??null,provenance:r.metadata.winner===undefined?null:metadataProvenance(r.metadata),pages});
    }
    await client.query('ROLLBACK');return out;
  }finally{client.release();await pool.end();}
}
function sample(v,file,tag,checkpoint=false){
  const time=join(output,tag+'.time');
  const args=v==='rust'?[binary,checkpoint?'replay-checkpoint':'replay',file,'1']:[process.execPath,resolve('experiments/rust-worker/replay.mjs'),'child',file,checkpoint?'checkpoint':'plain'];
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
  const altered=structuredClone(journeys[0]);altered.stops[0][1]+=1000;
  const repeated=[...journeys,...journeys,...journeys,altered,altered];
  const cpfile=join(output,'checkpoint-fixture.json');writeFileSync(cpfile,JSON.stringify({journeys:repeated}));
  let cpExpected;const cpData=[];
  for(let i=0;i<3;i++)for(const v of (i%2===0?['ts','rust']:['rust','ts'])){
    const {result,...m}=sample(v,cpfile,'checkpoint-'+i+'-'+v,true);
    if(cpExpected===undefined)cpExpected=result;
    assert.deepEqual(result,cpExpected,'checkpoint '+v);
    assert.ok(result.slice(journeys.length,journeys.length*3).every(x=>x.pages===0));
    assert.ok(result.at(-2).pages>=2);assert.equal(result.at(-1).pages,0);
    cpData.push({v,...m});
  }
  const cpLines=['# Versioned checkpoint: repeated replay and topology invalidation','','| Runtime | CPU ms | Peak RSS MiB | Work ms |','|---|---:|---:|---:|'];
  for(const v of ['ts','rust']){const xs=cpData.filter(x=>x.v===v),med=k=>xs.map(x=>x[k]).sort((a,b)=>a-b)[1];cpLines.push('| '+[v,med('cpuMs').toFixed(0),med('rssMiB').toFixed(2),med('workMs').toFixed(2)].join(' | ')+' |');}
  const cpMd=cpLines.join('\n')+'\n';writeFileSync(join(output,'checkpoint-report.md'),cpMd);writeFileSync(join(output,'checkpoint-report.json'),JSON.stringify(cpData,null,2));
  if(process.env.GITHUB_STEP_SUMMARY)appendFileSync(process.env.GITHUB_STEP_SUMMARY,cpMd);
  console.log('CHECKPOINT PARITY OK');console.log(cpMd);
}
if(resolve(process.argv[1])===resolve('experiments/rust-worker/replay.mjs')&&process.argv[2]==='child'){
  const f=JSON.parse(readFileSync(process.argv[3],'utf8')),start=performance.now(),result=await runTs(f,process.argv[4]==='checkpoint');
  console.log(JSON.stringify({workMs:performance.now()-start,result}));
}
