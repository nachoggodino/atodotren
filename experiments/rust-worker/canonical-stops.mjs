import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync,readFileSync,appendFileSync } from 'node:fs';
import { resolve,join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { workerPool } from '../../tests/helpers/resource-audit-workload.mjs';
import { canonicalizeJourneys } from '../../packages/canonical-journeys/dist/index.js';
import { replayEvidencePages } from '../../packages/canonical-journeys/dist/checkpoint.js';
import { persistCanonicalStops } from '../../packages/canonical-journeys/dist/stop-writer.js';
const output=resolve('rust-evidence-report'),binary=resolve('experiments/rust-worker/lab/target/release/atodotren-rust-lab');
const snapshot="SELECT COALESCE(jsonb_agg(to_jsonb(s)-'updated_at' ORDER BY service_date,journey_id,stop_sequence),'[]'::jsonb)::text AS snapshot FROM core.journey_stop s";
async function runTs(f){
  const pool=workerPool(),client=await pool.connect(),changes=[];
  try{
    await client.query('BEGIN');
    for(const j of f.writes){
      let changed=0;
      const proxy={query:async(sql,args)=>{const r=await client.query(sql,args);changed+=r.rowCount??0;return r;}};
      const states=j.states.map(s=>Object.fromEntries(Object.entries(s).map(([k,v])=>[k,v!==null&&['scheduledArrivalAt','renfeArrivalAt','firstPresenceAt','firstCapturedAt','selectedCapturedAt','selectedSourceAt'].includes(k)?new Date(v):v])));
      await persistCanonicalStops(proxy,j.serviceDate,j.journeyId,states,j.algorithmVersion,j.repairVersion,j.matchingMethod,j.matchingVersion);
      changes.push(changed);
    }
    const rows=JSON.parse((await client.query(snapshot)).rows[0].snapshot);
    await client.query('ROLLBACK');return {changes,rows};
  }finally{client.release();await pool.end();}
}
function sample(v,file,tag){
  const time=join(output,tag+'.time'),args=v==='rust'?[binary,'canonical-stops',file,'1']:[process.execPath,resolve('experiments/rust-worker/canonical-stops.mjs'),'child',file];
  const r=spawnSync('/usr/bin/time',['-f','%U %S %M %e','-o',time,...args],{encoding:'utf8',timeout:240000,maxBuffer:64*1024*1024});
  assert.equal(r.status,0,r.error?.message??r.stderr);
  const {result,workMs}=JSON.parse(r.stdout),[u,s,rss,wall]=readFileSync(time,'utf8').trim().split(/\s+/).map(Number);
  return {result,workMs,cpuMs:(u+s)*1000,rssMiB:rss/1024,wall};
}
export async function canonicalStopsBenchmark(pool){
  const report=await canonicalizeJourneys({pool,limit:12});
  assert.deepEqual(report.errors,{});assert.equal(report.journeysCreated,12);
  const client=await pool.connect(),writes=[];
  try{
    const {rows:journeys}=await client.query("SELECT id::text,service_date::text,feed_version_id::text,source_trip_id,start_time,matching_method,matching_version FROM core.journey ORDER BY id");
    for(const j of journeys){
      const stops=(await client.query('SELECT stop_sequence,scheduled_arrival_at FROM core.journey_stop WHERE service_date=$1::date AND journey_id=$2 ORDER BY stop_sequence',[j.service_date,j.id])).rows;
      const replay=await replayEvidencePages(client,[j.feed_version_id,j.source_trip_id,j.service_date,j.start_time],stops);
      const states=[...replay.states.values()].map(s=>Object.fromEntries(Object.entries(s).map(([k,v])=>[k,v instanceof Date?v.getTime():v])));
      const base={serviceDate:j.service_date,journeyId:j.id,states,algorithmVersion:'canonical-v1',repairVersion:0,matchingMethod:j.matching_method,matchingVersion:j.matching_version};
      writes.push(base);
      const changed=structuredClone(base);
      for(const s of changed.states)if(s.status==='reported_only'&&s.selectedDelaySource==='provided_delay'){s.providedDelay+=1;s.selectedDelay+=1;}
      writes.push(changed,changed);
    }
  }finally{client.release();}
  const file=join(output,'canonical-stops-fixture.json');writeFileSync(file,JSON.stringify({writes}));
  const data=[];let expected;
  for(let i=0;i<3;i++)for(const v of (i%2===0?['ts','rust']:['rust','ts'])){
    const {result,...m}=sample(v,file,'canonical-stops-'+i+'-'+v);
    if(expected===undefined)expected=result;
    assert.deepEqual(result,expected,'canonical stop SQL parity '+v);
    for(let i=0;i<result.changes.length;i+=3){assert.equal(result.changes[i],0);assert.ok(result.changes[i+1]>0);assert.equal(result.changes[i+2],0);}
    data.push({v,...m});
  }
  const lines=['# Native canonical stop writer','','| Runtime | CPU ms | Peak RSS MiB | Work ms |','|---|---:|---:|---:|'];
  for(const v of ['ts','rust']){const xs=data.filter(x=>x.v===v),med=k=>xs.map(x=>x[k]).sort((a,b)=>a-b)[1];lines.push('| '+[v,med('cpuMs').toFixed(0),med('rssMiB').toFixed(2),med('workMs').toFixed(2)].join(' | ')+' |');}
  const md=lines.join('\n')+'\n';writeFileSync(join(output,'canonical-stops-report.md'),md);writeFileSync(join(output,'canonical-stops-report.json'),JSON.stringify(data,null,2));
  if(process.env.GITHUB_STEP_SUMMARY)appendFileSync(process.env.GITHUB_STEP_SUMMARY,md);
  console.log('CANONICAL STOP WRITER PARITY OK');console.log(md);
}
if(resolve(process.argv[1])===resolve('experiments/rust-worker/canonical-stops.mjs')&&process.argv[2]==='child'){
  const f=JSON.parse(readFileSync(process.argv[3],'utf8')),start=performance.now(),result=await runTs(f);console.log(JSON.stringify({workMs:performance.now()-start,result}));
}
