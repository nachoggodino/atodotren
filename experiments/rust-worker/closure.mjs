import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync,readFileSync,appendFileSync } from 'node:fs';
import { resolve,join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { workerPool } from '../../tests/helpers/resource-audit-workload.mjs';
import { closeJourneys } from '../../packages/canonical-journeys/dist/index.js';
const output=resolve('rust-evidence-report'),binary=resolve('experiments/rust-worker/lab/target/release/atodotren-rust-lab');
async function ts(f){
 const pool=workerPool(),client=await pool.connect(),reports=[];
 const proxy={query:(...args)=>client.query(...args),connect:async()=>({release(){},query:async(sql,args)=>{
  if(sql==='BEGIN')return client.query('SAVEPOINT closure');
  if(sql==='COMMIT')return client.query('RELEASE SAVEPOINT closure');
  if(sql==='ROLLBACK'){await client.query('ROLLBACK TO SAVEPOINT closure');return client.query('RELEASE SAVEPOINT closure');}
  return client.query(sql,args);
 }})};
 try{
  await client.query('BEGIN');
  for(const opts of f.options){const r=await closeJourneys({pool:proxy,...opts,now:new Date(opts.now)});reports.push({journeysClosed:r.journeysClosed,statuses:r.statuses,errors:r.errors});}
  const out={reports};
  for(const [k,sql] of [
   ['journeys',"SELECT COALESCE(jsonb_agg(to_jsonb(j)-'updated_at' ORDER BY service_date,id),'[]'::jsonb)::text AS snapshot FROM core.journey j"],
   ['stops',"SELECT COALESCE(jsonb_agg(to_jsonb(s)-'updated_at' ORDER BY service_date,journey_id,stop_sequence),'[]'::jsonb)::text AS snapshot FROM core.journey_stop s"]
  ])out[k]=JSON.parse((await client.query(sql)).rows[0].snapshot);
  await client.query('ROLLBACK');return out;
 }finally{client.release();await pool.end();}
}
function sample(v,file,tag){
 const time=join(output,tag+'.time'),args=v==='rust'?[binary,'close-journeys',file,'1']:[process.execPath,resolve('experiments/rust-worker/closure.mjs'),'child',file];
 const r=spawnSync('/usr/bin/time',['-f','%U %S %M %e','-o',time,...args],{encoding:'utf8',timeout:120000,maxBuffer:64*1024*1024});
 assert.equal(r.status,0,r.error?.message??r.stderr);
 const {result,workMs}=JSON.parse(r.stdout),[u,s,rss]=readFileSync(time,'utf8').trim().split(/\s+/).map(Number);
 return {result,workMs,cpuMs:(u+s)*1000,rssMiB:rss/1024};
}
export async function closureBenchmark(pool){
 const rows=(await pool.query("SELECT service_date::text,id::text,scheduled_start_at,scheduled_end_at FROM core.journey WHERE finalized_at IS NULL ORDER BY id")).rows;
 assert.ok(rows.length>=12);
 const date=rows[0].service_date;
 // Exclude one journey through a newer evidence version even when all schedules are in the past.
 await pool.query("UPDATE core.journey SET evidence_version=NULL WHERE service_date=$1::date AND id=$2",[date,rows[0].id]);
 const early=new Date(Math.min(...rows.map(j=>j.scheduled_start_at.getTime()))-1000).toISOString();
 const late=new Date(Math.max(...rows.map(j=>j.scheduled_end_at.getTime()))+3*3600000).toISOString();
 const file=join(output,'closure-fixture.json');writeFileSync(file,JSON.stringify({options:[{now:early,serviceDate:date,limit:100},{now:late,serviceDate:date,limit:4},{now:late,serviceDate:date,limit:100},{now:late,serviceDate:date,limit:100}]}));
 let expected;const data=[];
 for(let i=0;i<3;i++)for(const v of (i%2===0?['ts','rust']:['rust','ts'])){
  const {result,...m}=sample(v,file,'closure-'+i+'-'+v);
  if(expected===undefined)expected=result;
  assert.deepEqual(result,expected,'closure parity '+v);
  assert.deepEqual(result.reports.map(r=>r.journeysClosed),[0,4,rows.length-5,0]);
  assert.ok(result.journeys.find(j=>String(j.id)===rows[0].id).finalized_at===null);
  assert.ok(result.stops.some(s=>s.evidence_status==='missing_evidence'));
  data.push({v,...m});
 }
 const lines=['# Native journey closure','','| Runtime | CPU ms | Peak RSS MiB | Work ms |','|---|---:|---:|---:|'];
 for(const v of ['ts','rust']){const xs=data.filter(x=>x.v===v),med=k=>xs.map(x=>x[k]).sort((a,b)=>a-b)[1];lines.push('| '+[v,med('cpuMs').toFixed(0),med('rssMiB').toFixed(2),med('workMs').toFixed(2)].join(' | ')+' |');}
 const md=lines.join('\n')+'\n';writeFileSync(join(output,'closure-report.md'),md);writeFileSync(join(output,'closure-report.json'),JSON.stringify(data,null,2));
 if(process.env.GITHUB_STEP_SUMMARY)appendFileSync(process.env.GITHUB_STEP_SUMMARY,md);
 console.log('JOURNEY CLOSURE PARITY OK');console.log(md);
}
if(resolve(process.argv[1])===resolve('experiments/rust-worker/closure.mjs')&&process.argv[2]==='child'){
 const f=JSON.parse(readFileSync(process.argv[3],'utf8')),start=performance.now(),result=await ts(f);console.log(JSON.stringify({workMs:performance.now()-start,result}));
}
