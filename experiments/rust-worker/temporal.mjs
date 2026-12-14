import { contractDigest } from '../../tests/helpers/native-contract-digest.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync,writeFileSync,readFileSync,appendFileSync } from 'node:fs';
import { resolve,join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { matchTrip,tripLookupKey,fallbackLookupKey } from '../../packages/gtfs-realtime/dist/matcher.js';
import { serviceInstantSeconds } from '../../packages/gtfs-realtime/dist/service-date.js';
const output=resolve('rust-temporal-report'),binary=resolve('crates/worker-native/target/release/atodotren-native');
const date='2026-10-25',old='2026-10-24',instant=Date.parse(date+'T09:00:00Z')/1000;
const trip=(i,fixtureId,versionPosition,serviceDates,firstTimeSeconds=36000)=>({fixtureId,versionPosition,tripId:'10T-'+i,routeId:'10R-'+i,feedVersionId:versionPosition==='active'?'11':'10',serviceId:'svc',lineId:'1',branchId:'1',servicePatternId:'1',serviceDates,firstTimeSeconds,stops:[{stopSequence:1,stopId:'A',arrivalSeconds:firstTimeSeconds},{stopSequence:2,stopId:'B',arrivalSeconds:firstTimeSeconds+120},{stopSequence:3,stopId:'A',arrivalSeconds:firstTimeSeconds+240}]});
function fixture(n){
  const candidates=[],queries=[],incompleteLookupKeys=[tripLookupKey('incomplete'),fallbackLookupKey('10R-incomplete',36000)],knownNationalTripIds=['national'];
  function q(descriptor,stops=[],fallbackInstantSeconds){queries.push({descriptor:{scheduleRelationship:'SCHEDULED',...descriptor},stops,fallbackInstantSeconds});}
  for(let i=0;i<n;i++){
    const t='10T-'+i,r='10R-'+i;
    candidates.push(trip(i,'a'+i,'active',i%7===0?[old]:[date,old]));
    if(i%3===0)candidates.push(trip(i,'p'+i,'previous',[date]));
    if(i%11===0)candidates.push(trip(i,'a2-'+i,'active',[date]));
    q({tripId:t,routeId:r,startDate:'20261025'});
    q({tripId:t},[],instant);
    q({routeId:r,startTime:'10:00:00'},[{stopSequence:2,stopId:'B',arrivalTime:instant+120}],instant);
    q({routeId:r,startTime:'10:00:00'},[{stopId:'wrong'}],instant);
    q({tripId:t,startDate:'20261026'});
  }
  candidates.push(trip('undated','u','active',undefined),trip('empty','e','active',[]),trip('tie','tie','active',[old,date]),trip('extended','extended','active',[old],97200),trip('incomplete','incomplete','active',[date]));
  q({tripId:'10T-undated'});q({tripId:'10T-empty'});q({tripId:'10T-extended',startTime:'27:00:00'},[],Date.parse(date+'T02:00:00Z')/1000);
  q({tripId:'10T-tie'},[],Math.floor((serviceInstantSeconds(old,36000)+serviceInstantSeconds(date,36000))/2));
  q({tripId:'incomplete'});q({routeId:'10R-incomplete',startTime:'10:00:00'});q({tripId:'national'});q({routeId:'20R'});q({routeId:'10R-0',startTime:'10:99:00'});q({tripId:'10T-1'},[{stopId:'A',arrivalTime:instant}],instant);
  return {candidates,queries,incompleteLookupKeys,knownNationalTripIds,instants:[['2026-03-29',9000],['2026-10-25',9000],['2026-10-24',97200],['2026-03-28',97200]]};
}
function ts(f){
  const index={candidates:f.candidates.map(c=>({...c,serviceDates:c.serviceDates===undefined?undefined:new Set(c.serviceDates)})),incompleteLookupKeys:new Set(f.incompleteLookupKeys),knownNationalTripIds:new Set(f.knownNationalTripIds)};
  const cache=new Map();
  return {matches:f.queries.map(q=>{const r=matchTrip(index,q.descriptor,q.stops,{fallbackInstantSeconds:q.fallbackInstantSeconds,serviceInstantCache:cache});return {disposition:r.disposition,...(r.candidate?{candidate:r.candidate.fixtureId}:{}),...(r.inferredServiceDate?{inferredServiceDate:r.inferredServiceDate}:{})}}),instants:f.instants.map(([d,s])=>serviceInstantSeconds(d,s,cache))};
}
function execute(v,path,repeats,tag){
  const time=join(output,tag+'.time'),args=v==='rust'?[binary,'match-full',path,String(repeats)]:[process.execPath,process.argv[1],'child',path,String(repeats)];
  const r=spawnSync('/usr/bin/time',['-f','%U %S %M %e','-o',time,...args],{encoding:'utf8',timeout:120000,maxBuffer:64*1024*1024});
  assert.equal(r.status,0,r.error?.message??r.stderr);
  const {result,workMs}=JSON.parse(r.stdout),[u,s,rss,wall]=readFileSync(time,'utf8').trim().split(/\s+/).map(Number);
  return {result,workMs,cpuMs:(u+s)*1000,rssMiB:rss/1024,wall};
}
function report(){
  mkdirSync(output,{recursive:true});const data=[];
  for(const [n,repeats] of [[120,10],[1200,5]]){
    const path=join(output,'fixture-'+n+'.json');writeFileSync(path,JSON.stringify(fixture(n)));
    let expected;
    for(let i=0;i<3;i++)for(const v of (i%2===0?['ts','rust']:['rust','ts'])){
      const {result,...m}=execute(v,path,repeats,n+'-'+i+'-'+v);
      if(expected===undefined)expected=result;
      assert.deepEqual(result,expected,'full matching '+n+' '+v);data.push({n,repeats,v,...m});
    }
    console.log('NATIVE_CONTRACT_REFERENCE '+JSON.stringify({contract:'temporal',size:n,sha256:contractDigest(expected)}));
    console.log('TEMPORAL PARITY OK '+n);
  }
  const lines=['# Native temporal matching','','| Candidate trip IDs | Runtime | CPU ms | Peak RSS MiB | Work ms |','|---:|---|---:|---:|---:|'];
  for(const n of [120,1200])for(const v of ['ts','rust']){const xs=data.filter(x=>x.n===n&&x.v===v),med=k=>xs.map(x=>x[k]).sort((a,b)=>a-b)[1];lines.push('| '+[n,v,med('cpuMs').toFixed(0),med('rssMiB').toFixed(2),med('workMs').toFixed(2)].join(' | ')+' |');}
  const md=lines.join('\n')+'\n';writeFileSync(join(output,'report.md'),md);writeFileSync(join(output,'report.json'),JSON.stringify(data,null,2));if(process.env.GITHUB_STEP_SUMMARY)appendFileSync(process.env.GITHUB_STEP_SUMMARY,md);console.log(md);
}
if(process.argv[2]==='child'){
  const f=JSON.parse(readFileSync(process.argv[3],'utf8')),start=performance.now();let result;
  for(let i=0;i<Number(process.argv[4]);i++)result=ts(f);
  console.log(JSON.stringify({workMs:performance.now()-start,result}));
}else report();
