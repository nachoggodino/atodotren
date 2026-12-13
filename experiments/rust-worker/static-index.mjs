import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync,writeFileSync,readFileSync,appendFileSync } from 'node:fs';
import { mkdtemp,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve,join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { prepareDatabase,workerPool,importFixture,shiftDate } from '../../tests/helpers/resource-audit-workload.mjs';
import { StaticMatchCache } from '../../packages/gtfs-realtime/dist/static-cache.js';
import { readStaticMatchVersion,loadStaticMatchIndex } from '../../packages/gtfs-realtime/dist/matcher.js';
const output=resolve('rust-static-report'),binary=resolve('crates/worker-native/target/release/atodotren-native');
function sortIndex(i){
  i.candidates.sort((a,b)=>a.fixtureId.localeCompare(b.fixtureId));
  for(const c of i.candidates)if(c.serviceDates)c.serviceDates.sort();
  i.incompleteLookupKeys.sort();return i;
}
async function ts(f){
  const pool=workerPool();let req;
  const cache=new StaticMatchCache(pool,async(...a)=>{if(req.failVersion)throw Error('version failure');return readStaticMatchVersion(...a)},async(...a)=>{if(req.failLoad)throw Error('load failure');return loadStaticMatchIndex(...a)});
  const out=[];
  try{
    for(req of f.requests){
      try{
        const i=await cache.load(req.descriptors,req.routes,req.stops,req.inferenceDates,req.now);
        const candidates=i.candidates.map((candidate)=>{const c={...candidate};delete c.serviceCalendar;delete c.serviceDates;const serviceDates=candidate.serviceDates;return {...c,fixtureId:JSON.stringify([c.feedVersionId,c.tripId]),...(serviceDates===undefined?{}:{serviceDates:[...serviceDates]})};});
        out.push({index:sortIndex({versionIdentity:i.versionIdentity,candidates,alertRoutes:Object.fromEntries(i.alertRoutes??[]),alertStops:Object.fromEntries(i.alertStops??[]),incompleteLookupKeys:[...(i.incompleteLookupKeys??[])]}),fallback:cache.usedFallback});
      }catch(e){if(!req.expectError)throw e;out.push({error:true});}
    }
    return out;
  }finally{await pool.end();}
}
function sample(v,file,tag){
  const time=join(output,tag+'.time'),args=v==='rust'?[binary,'static-index',file,'1']:[process.execPath,process.argv[1],'child',file];
  const r=spawnSync('/usr/bin/time',['-f','%U %S %M %e','-o',time,...args],{encoding:'utf8',timeout:240000,maxBuffer:64*1024*1024});
  assert.equal(r.status,0,r.error?.message??r.stderr);
  const {result,workMs}=JSON.parse(r.stdout),[u,s,rss,wall]=readFileSync(time,'utf8').trim().split(/\s+/).map(Number);
  for(const x of result)if(x.index)sortIndex(x.index);
  return {result,workMs,cpuMs:(u+s)*1000,rssMiB:rss/1024,wall};
}
function fixture(date,n){
  const d=i=>({tripId:'10TRIP-METER-'+String(i).padStart(4,'0'),routeId:'10T0001C1',startDate:date.replaceAll('-',''),scheduleRelationship:'SCHEDULED'});
  const request=(now,descriptors=[],extra={})=>({now,descriptors,routes:[],stops:[],inferenceDates:[date,shiftDate(date,-1)],...extra});
  const base=Array.from({length:n},(_,i)=>d(320+i));
  return {requests:[
    request(0,base,{failVersion:true,expectError:true}),
    request(1,[],{routes:['10T0001C1'],stops:['10STOP-A']}),
    request(2,base),
    request(3,base,{failLoad:true}),
    request(4,[...base,d(900)],{failLoad:true}),
    request(5,[...base,d(900)]),
    request(6,[{routeId:'10T0001C1',startTime:'05:00:00',scheduleRelationship:'SCHEDULED'}]),
    request(7,[{tripId:'missing',scheduleRelationship:'SCHEDULED'}]),
    request(8,[{tripId:'missing',scheduleRelationship:'SCHEDULED'}],{failLoad:true}),
    request(300002,base,{failVersion:true}),
    request(300003,base,{inferenceDates:[shiftDate(date,1)]}),
    request(300004,[],{routes:['missing-route'],stops:['missing-stop'],failLoad:true}),
  ]};
}
async function report(){
  mkdirSync(output,{recursive:true});
  const admin=await prepareDatabase(),pool=workerPool(),dir=await mkdtemp(join(tmpdir(),'rust-static-'));
  const data=[];
  try{
    await importFixture(pool,dir);
    // A previous static version is real, not a synthetic index.
    await importFixture(pool,dir,'next');
    const date=(await admin.query('SELECT current_date::text AS date')).rows[0].date;
    for(const n of [12,120]){
      const file=join(output,'fixture-'+n+'.json');writeFileSync(file,JSON.stringify(fixture(date,n)));
      let expected;
      for(let i=0;i<3;i++)for(const v of (i%2===0?['ts','rust']:['rust','ts'])){
        const {result,...m}=sample(v,file,n+'-'+i+'-'+v);
        if(expected===undefined)expected=result;
        assert.deepEqual(result,expected,'static cache parity '+n+' '+v);
        assert.equal(result[1].index.candidates.length,0);
        assert.ok(result[2].index.candidates.length>=n);
        assert.equal(result[3].fallback,false);
        assert.equal(result[4].fallback,true);
        assert.equal(result[4].index.incompleteLookupKeys.length,1);
        assert.equal(result[8].fallback,false);
        assert.equal(result[9].fallback,true);
        data.push({n,v,...m});
      }
      console.log('STATIC CACHE PARITY OK '+n);
    }
    const lines=['# Native static cache against real schema','','| Trains | Runtime | CPU ms | Peak RSS MiB | Work ms |','|---:|---|---:|---:|---:|'];
    for(const n of [12,120])for(const v of ['ts','rust']){const xs=data.filter(x=>x.n===n&&x.v===v),med=k=>xs.map(x=>x[k]).sort((a,b)=>a-b)[1];lines.push('| '+[n,v,med('cpuMs').toFixed(0),med('rssMiB').toFixed(2),med('workMs').toFixed(2)].join(' | ')+' |');}
    const md=lines.join('\n')+'\n';writeFileSync(join(output,'report.md'),md);writeFileSync(join(output,'report.json'),JSON.stringify(data,null,2));if(process.env.GITHUB_STEP_SUMMARY)appendFileSync(process.env.GITHUB_STEP_SUMMARY,md);console.log(md);
  }finally{await pool.end();await admin.end();await rm(dir,{recursive:true,force:true});}
}
if(process.argv[2]==='child'){
  const f=JSON.parse(readFileSync(process.argv[3],'utf8')),start=performance.now(),result=await ts(f);
  console.log(JSON.stringify({workMs:performance.now()-start,result}));
}else await report();
