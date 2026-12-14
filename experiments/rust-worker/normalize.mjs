import { contractDigest } from '../../tests/helpers/native-contract-digest.mjs';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync,writeFileSync,readFileSync,appendFileSync } from 'node:fs';
import { resolve,dirname,join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { decodeFeed,normalizeFeed,protobufTypes as pb } from '../../packages/gtfs-realtime/dist/index.js';
const output=resolve('rust-normalize-report'),binary=resolve('crates/worker-native/target/release/atodotren-native');
const date='2026-12-10',timestamp=Date.parse(date+'T09:00:00Z')/1000;
function fixture(dir,n,edge){
  mkdirSync(dir,{recursive:true});
  const candidates=[],feeds=[];
  function add(kind,entity,stamp=timestamp){
    const file=feeds.length+'.pb',capturedAt=new Date(stamp*1000).toISOString();
    writeFileSync(join(dir,file),pb.FeedMessage.encode({header:{gtfsRealtimeVersion:'2.0',timestamp:stamp},entity}).finish());
    feeds.push({file,kind,capturedAt});
  }
  const trip=(i,explicit=true)=>({tripId:'10T-'+i,routeId:'10R-'+i,...(explicit?{startDate:'20261210'}:{})});
  for(let i=0;i<n;i++)candidates.push({fixtureId:'a'+i,versionPosition:'active',tripId:'10T-'+i,routeId:'10R-'+i,firstTimeSeconds:36000,serviceDates:['2026-12-09',date,'2026-12-11'],feedVersionId:'1',serviceId:'svc',lineId:'2',branchId:'3',servicePatternId:'4',shapeId:'shape',stops:[{stopSequence:1,stopId:'A',stationId:'11',arrivalSeconds:36000},{stopSequence:2,stopId:'B',stationId:'12',arrivalSeconds:36120},{stopSequence:3,stopId:'A',stationId:'11',arrivalSeconds:36240}]});
  const alertRoutes={'10R-0':{feedVersionId:'1',lineId:'2'}},alertStops={A:{feedVersionId:'1',stationId:'11'}};
  for(let cycle=0;cycle<3;cycle++){
    const stamp=timestamp+cycle*30;
    add('trip_updates',candidates.map((c,i)=>({id:'t'+i,tripUpdate:{trip:{...trip(i,i%7!==0),...(i%17===0?{scheduleRelationship:3}:{})},timestamp:stamp,stopTimeUpdate:[{stopSequence:1,stopId:'A',arrival:{time:stamp+30,delay:30}},{stopSequence:2,stopId:'B',...(i%11===0?{scheduleRelationship:1}:{arrival:{delay:i%30-10}})},{stopSequence:3,stopId:'A',departure:{delay:4}}]}})),stamp);
    add('vehicle_positions',candidates.map((c,i)=>({id:'v'+i,vehicle:{trip:trip(i,i%5!==0),timestamp:stamp,vehicle:{id:'veh-'+i},currentStopSequence:2,stopId:'B',currentStatus:i%3,...(i%2===0?{position:{latitude:40.4466,longitude:-3.6924}}:{})}})),stamp);
    add('service_alerts',[{id:'a'+cycle,alert:{activePeriod:[{start:stamp}],informedEntity:[{routeId:'10R-0',stopId:'A',trip:trip(0)},{routeId:'20R'}],cause:3,effect:3,headerText:{translation:[{text:'Aviso',language:'es'}]},descriptionText:{translation:[{text:'Retrasos',language:'es'}]},...(cycle%2?{url:{translation:[{text:'https://example.invalid'}]}}:{})}}],stamp);
  }
  if(edge){
    candidates.push({...candidates[0],fixtureId:'duplicate',feedVersionId:'2'});
    add('trip_updates',[{id:'ambiguous',tripUpdate:{trip:trip(0)}},{id:'invalid-stop',tripUpdate:{trip:trip(1),stopTimeUpdate:[{stopSequence:999,stopId:'Z',arrival:{delay:1}}]}},{id:'bad-prediction',tripUpdate:{trip:trip(2),stopTimeUpdate:[{stopSequence:1,arrival:{time:timestamp+90000,delay:2}}]}},{id:'national',tripUpdate:{trip:{tripId:'national',routeId:'20R'}}},{id:'missing',tripUpdate:{trip:{tripId:'missing'}}},{id:'invalid',tripUpdate:{trip:{routeId:'10R-1'}}},{id:'invalid-national',tripUpdate:{trip:{routeId:'20R'}}},{id:'fallback',tripUpdate:{trip:{routeId:'10R-1',startTime:'10:00:00',startDate:'20261210'},stopTimeUpdate:[{stopSequence:1,arrival:{delay:0}}]}}]);
    add('vehicle_positions',[{id:'ambig-stop',vehicle:{trip:trip(1),stopId:'A',timestamp,currentStatus:1}},{id:'no-position',vehicle:{trip:trip(2)}},{id:'stop-id',vehicle:{trip:trip(3),stopId:'B',timestamp,currentStatus:1}},{id:'no-trip',vehicle:{}}]);
  }
  const path=join(dir,'fixture.json');writeFileSync(path,JSON.stringify({candidates,feeds,alertRoutes,alertStops}));return path;
}
function stable(v){if(v===null||typeof v!=='object')return JSON.stringify(v);if(Array.isArray(v))return '['+v.map(stable).join(',')+']';return '{'+Object.keys(v).filter(k=>v[k]!==undefined).sort().map(k=>JSON.stringify(k)+':'+stable(v[k])).join(',')+'}';}
const digest=v=>createHash('sha256').update(stable(v)).digest('hex');
function ts(f,path,stream=false){
  const idx={candidates:f.candidates.map(c=>({...c,serviceDates:new Set(c.serviceDates)})),alertRoutes:new Map(Object.entries(f.alertRoutes)),alertStops:new Map(Object.entries(f.alertStops))};
  return f.feeds.map(x=>{const batch={ok:normalizeFeed(decodeFeed(readFileSync(join(dirname(path),x.file)),x.kind),new Date(x.capturedAt),idx)};return stream?digest(batch):batch;});
}
function execute(v,path,repeats,tag){
  const time=join(output,tag+'.time'),args=v.startsWith('rust')?[binary,v==='rust-stream'?'normalize-stream':'normalize',path,String(repeats)]:[process.execPath,process.argv[1],'child',path,String(repeats),v];
  const r=spawnSync('/usr/bin/time',['-f','%U %S %M %e','-o',time,...args],{encoding:'utf8',timeout:240000,maxBuffer:64*1024*1024});
  assert.equal(r.status,0,r.error?.message??r.stderr);
  const {result,workMs}=JSON.parse(r.stdout),[u,s,rss,wall]=readFileSync(time,'utf8').trim().split(/\s+/).map(Number);
  return {result,workMs,cpuMs:(u+s)*1000,rssMiB:rss/1024,wall};
}
function report(){
  mkdirSync(output,{recursive:true});const data=[];
  for(const [n,repeats,edge] of [[12,1,true],[120,6,false],[1200,2,false]]){
    const path=fixture(join(output,'fixture-'+n),n,edge);let expected;
    for(let i=0;i<3;i++)for(const v of (i%2===0?['ts','rust','ts-stream','rust-stream']:['rust','ts','rust-stream','ts-stream'])){
      const {result,...m}=execute(v,path,repeats,n+'-'+i+'-'+v);
      // JSON serialization discards undefined properties exactly as spool payloads.
      if(expected===undefined)expected=result;
      assert.deepEqual(result,v.endsWith('-stream')?expected.map(digest):expected,'normalized operations and checksums '+n+' '+v);data.push({n,repeats,v,...m});
    }
    console.log('NATIVE_CONTRACT_REFERENCE '+JSON.stringify({contract:'normalize',size:n,sha256:contractDigest(expected),streamSha256:contractDigest(expected.map(digest))}));
    console.log('NORMALIZATION PARITY OK '+n);
  }
  const lines=['# Native decode + match + normalize','','Stream variants digest each completed feed and release it; all digests must match the full TS output. Both runtimes include digest cost.','','| Trains | Runtime | CPU ms | Peak RSS MiB | Work ms |','|---:|---|---:|---:|---:|'];
  for(const n of [120,1200])for(const v of ['ts','rust','ts-stream','rust-stream']){const xs=data.filter(x=>x.n===n&&x.v===v),med=k=>xs.map(x=>x[k]).sort((a,b)=>a-b)[1];lines.push('| '+[n,v,med('cpuMs').toFixed(0),med('rssMiB').toFixed(2),med('workMs').toFixed(2)].join(' | ')+' |');}
  const md=lines.join('\n')+'\n';writeFileSync(join(output,'report.md'),md);writeFileSync(join(output,'report.json'),JSON.stringify(data,null,2));if(process.env.GITHUB_STEP_SUMMARY)appendFileSync(process.env.GITHUB_STEP_SUMMARY,md);console.log(md);
}
if(process.argv[2]==='child'){
  const path=process.argv[3],f=JSON.parse(readFileSync(path,'utf8')),start=performance.now();let result;
  for(let i=0;i<Number(process.argv[4]);i++)result=ts(f,path,process.argv[5]==='ts-stream');
  console.log(JSON.stringify({workMs:performance.now()-start,result}));
}else report();
