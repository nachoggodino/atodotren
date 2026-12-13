import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync,writeFileSync,readFileSync,appendFileSync } from 'node:fs';
import { mkdtemp,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve,join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { prepareDatabase,workerPool,importFixture,prepareFeeds } from '../../tests/helpers/resource-audit-workload.mjs';
import { decodeFeed,normalizeFeed,loadStaticMatchIndex } from '../../packages/gtfs-realtime/dist/index.js';
import { closureBenchmark } from './closure.mjs';
import { canonicalStopsBenchmark } from './canonical-stops.mjs';
import { replayBenchmark } from './replay.mjs';
import { acceptEvidence,insertEvidenceBatch,EVIDENCE_BATCH_SIZE } from '../../packages/gtfs-realtime/dist/evidence-writer.js';
const output=resolve('rust-evidence-report'),binary=resolve('experiments/rust-worker/lab/target/release/atodotren-rust-lab');
const [mode,path]=process.argv.slice(2);
const evidenceSql="SELECT COALESCE(jsonb_agg(to_jsonb(e)-'id' ORDER BY captured_at,idempotency_key),'[]'::jsonb)::text AS snapshot FROM ingest.stop_evidence e";
const stateSql="SELECT COALESCE(jsonb_agg(to_jsonb(e) ORDER BY evidence_key),'[]'::jsonb)::text AS snapshot FROM ingest.evidence_state e";
async function runTs(f){
  const pool=workerPool(),client=await pool.connect();
  try{
    await client.query('BEGIN');
    const counts=[];
    for(const ops of f.batches){
      let inserted=0,repeated=0,pending=[];
      for(const op of ops){
        if(await acceptEvidence(client,op)){
          inserted++;pending.push(op);
          if(pending.length===EVIDENCE_BATCH_SIZE){await insertEvidenceBatch(client,pending);pending=[];}
        }else repeated++;
      }
      await insertEvidenceBatch(client,pending);counts.push({inserted,repeated});
    }
    const evidence=JSON.parse((await client.query(evidenceSql)).rows[0].snapshot);
    const state=JSON.parse((await client.query(stateSql)).rows[0].snapshot);
    await client.query('ROLLBACK');return {counts,evidence,state};
  }finally{client.release();await pool.end();}
}
function sample(v,file,tag){
  const time=join(output,tag+'.time');
  const args=v==='rust'?[binary,'evidence',file,'1']:[process.execPath,process.argv[1],'child',file];
  const r=spawnSync('/usr/bin/time',['-f','%U %S %M %e','-o',time,...args],{encoding:'utf8',timeout:240000,maxBuffer:64*1024*1024});
  assert.equal(r.status,0,r.error?.message??r.stderr);
  const {result,workMs}=JSON.parse(r.stdout),[u,s,rss,wall]=readFileSync(time,'utf8').trim().split(/\s+/).map(Number);
  return {result,workMs,cpuMs:(u+s)*1000,rssMiB:rss/1024,wall};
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
      let expected;
      for(let i=0;i<3;i++)for(const v of (i%2===0?['ts','rust']:['rust','ts'])){
        const {result,...m}=sample(v,file,n+'-'+i+'-'+v);
        if(expected===undefined)expected=result;
        assert.deepEqual(result,expected,'database parity '+n+' '+v);
        assert.ok(result.counts.some(c=>c.repeated>0));
        assert.ok(result.evidence.length>0);
        data.push({n,v,...m});
      }
      assert.equal(Number((await admin.query('SELECT count(*) FROM ingest.stop_evidence')).rows[0].count),0);
      console.log('REAL SCHEMA PARITY OK '+n);
    }
    const lines=['# Native evidence writer — production PostgreSQL schema','','| Trains | Variant | CPU ms | Peak RSS MiB | Work ms |','|---:|---|---:|---:|---:|'];
    for(const n of [12,120])for(const v of ['ts','rust']){
      const xs=data.filter(x=>x.n===n&&x.v===v),med=k=>xs.map(x=>x[k]).sort((a,b)=>a-b)[1];
      lines.push('| '+[n,v,med('cpuMs').toFixed(0),med('rssMiB').toFixed(2),med('workMs').toFixed(2)].join(' | ')+' |');
    }
    const md=lines.join('\n')+'\n';
    writeFileSync(join(output,'report.md'),md);writeFileSync(join(output,'report.json'),JSON.stringify(data,null,2));
    if(process.env.GITHUB_STEP_SUMMARY)appendFileSync(process.env.GITHUB_STEP_SUMMARY,md);console.log(md);
    await replayBenchmark(pool,replayOps);
    await canonicalStopsBenchmark(pool);
    await closureBenchmark(pool);
  }finally{await pool.end();await admin.end();await rm(dir,{recursive:true,force:true});}
}
if(mode==='child'){
  const f=JSON.parse(readFileSync(path,'utf8')),start=performance.now(),result=await runTs(f);
  console.log(JSON.stringify({workMs:performance.now()-start,result}));
}else await report();
