import { contractDigest } from '../../tests/helpers/native-contract-digest.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync,writeFileSync,readFileSync,appendFileSync } from 'node:fs';
import { resolve,dirname,join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { decodeFeed,protobufTypes as pb } from '../../packages/gtfs-realtime/dist/index.js';
const output=resolve('rust-decoder-report'),binary=resolve('crates/worker-native/target/release/atodotren-native');
const timestamp=1800000000;
function fixture(dir,n,edge=false){
  mkdirSync(dir,{recursive:true});
  const feeds=[];
  function add(kind,entity,header={gtfsRealtimeVersion:'2.0',timestamp}){
    const file=feeds.length+'.pb';
    writeFileSync(join(dir,file),pb.FeedMessage.encode({header,entity}).finish());
    feeds.push({file,kind});
  }
  const trip=i=>({tripId:' 10T-'+i+' ',routeId:'10R',startDate:'20270115',startTime:'25:15:00'});
  const tr=(text,language)=>({text,language});
  const updates=Array.from({length:n},(_,i)=>({id:'t'+i,tripUpdate:{trip:trip(i),timestamp,stopTimeUpdate:[{stopSequence:1,stopId:'A',arrival:{time:timestamp+3,delay:-30}},{stopSequence:2,scheduleRelationship:1},{stopId:'C',departure:{delay:4}}]}}));
  const vehicles=Array.from({length:n},(_,i)=>({id:'v'+i,vehicle:{trip:trip(i),timestamp,currentStopSequence:1,stopId:' A ',currentStatus:i%3,vehicle:{id:'veh-'+i},position:{latitude:40.4466,longitude:-3.6924,bearing:12.5,speed:5.25}}}));
  const alerts=Array.from({length:Math.max(1,Math.ceil(n/12))},(_,i)=>({id:'a'+i,alert:{activePeriod:[{start:timestamp,end:timestamp+300},{start:timestamp}],informedEntity:[{routeId:'10R',stopId:' A ',trip:trip(i)}],cause:i%12+1,effect:i%11+1,headerText:{translation:[tr('English','en'),tr(' Aviso ','es-ES')]},descriptionText:{translation:[tr('Descripción','es')]},url:{translation:[tr('https://example.invalid','es')]}}}));
  add('trip_updates',updates);add('vehicle_positions',vehicles);add('service_alerts',alerts);
  if(edge){
    add('trip_updates',[{id:'empty'},{id:'deleted',isDeleted:true,tripUpdate:updates[0].tripUpdate},{id:'multi',tripUpdate:updates[0].tripUpdate,vehicle:vehicles[0].vehicle},{id:'wrong',vehicle:vehicles[0].vehicle},{id:'identity',tripUpdate:{trip:{routeId:'10R'}}},{id:'stop',tripUpdate:{trip:trip(1),stopTimeUpdate:[{arrival:{delay:0}}]}},{id:'fallback',tripUpdate:{trip:{routeId:'10R',startTime:'10:00:00'},stopTimeUpdate:[{stopSequence:0,arrival:{delay:0,time:0}}]}},{id:'blank',tripUpdate:{trip:{tripId:' '}}},{id:'optional',tripUpdate:{trip:trip(3),stopTimeUpdate:[{stopSequence:3}]}}]);
    add('vehicle_positions',[{id:'no-trip',vehicle:{}},{id:'identity',vehicle:{trip:{}}},{id:'no-position',vehicle:{trip:trip(4)}},{id:'optional-pos',vehicle:{trip:trip(4),position:{latitude:0,longitude:0}}}]);
    add('service_alerts',[{id:'empty-text',alert:{}},{id:'fallback-lang',alert:{headerText:{translation:[tr(' Bonjour ','fr')]},informedEntity:[{}]}}]);
    add('trip_updates',[],{gtfsRealtimeVersion:'2.0'});add('trip_updates',[],{gtfsRealtimeVersion:'2.0',timestamp,incrementality:1});
    add('trip_updates',[],{gtfsRealtimeVersion:' ',timestamp});
    const file='malformed.pb';writeFileSync(join(dir,file),Uint8Array.from([255,255]));feeds.push({file,kind:'trip_updates'});
  }
  const path=join(dir,'fixture.json');writeFileSync(path,JSON.stringify({feeds}));return path;
}
function ts(f,path){
  return f.feeds.map(spec=>{try{return {ok:decodeFeed(readFileSync(join(dirname(path),spec.file)),spec.kind)}}catch(e){return {error:e.code}}});
}
function execute(v,path,repeats,tag){
  const time=join(output,tag+'.time');
  const args=v==='rust'?[binary,'decode',path,String(repeats)]:[process.execPath,process.argv[1],'child',path,String(repeats)];
  const r=spawnSync('/usr/bin/time',['-f','%U %S %M %e','-o',time,...args],{encoding:'utf8',timeout:120000,maxBuffer:64*1024*1024});
  assert.equal(r.status,0,r.error?.message??r.stderr);
  const {result,workMs}=JSON.parse(r.stdout),[u,s,rss,wall]=readFileSync(time,'utf8').trim().split(/\s+/).map(Number);
  return {result,workMs,cpuMs:(u+s)*1000,rssMiB:rss/1024,wall};
}
function report(){
  mkdirSync(output,{recursive:true});const data=[];
  for(const [n,repeats,edge] of [[12,1,true],[120,60,false],[1200,12,false]]){
    const path=fixture(join(output,'fixture-'+n),n,edge);
    let expected;
    for(let i=0;i<3;i++)for(const v of (i%2===0?['ts','rust']:['rust','ts'])){
      const {result,...m}=execute(v,path,repeats,n+'-'+i+'-'+v);
      if(expected===undefined)expected=result;
      assert.deepEqual(result,expected,'decoder '+n+' '+v);
      data.push({n,repeats,v,...m});
    }
    console.log('NATIVE_CONTRACT_REFERENCE '+JSON.stringify({contract:'decoder',size:n,sha256:contractDigest(expected)}));
    console.log('DECODER PARITY OK '+n);
  }
  const lines=['# Native GTFS decoder (three feed types)','','| Entities per running feed | Runtime | CPU ms | Peak RSS MiB | Work ms |','|---:|---|---:|---:|---:|'];
  for(const n of [120,1200])for(const v of ['ts','rust']){
    const xs=data.filter(x=>x.n===n&&x.v===v),med=k=>xs.map(x=>x[k]).sort((a,b)=>a-b)[1];
    lines.push('| '+[n,v,med('cpuMs').toFixed(0),med('rssMiB').toFixed(2),med('workMs').toFixed(2)].join(' | ')+' |');
  }
  const md=lines.join('\n')+'\n';
  writeFileSync(join(output,'report.md'),md);writeFileSync(join(output,'report.json'),JSON.stringify(data,null,2));
  if(process.env.GITHUB_STEP_SUMMARY)appendFileSync(process.env.GITHUB_STEP_SUMMARY,md);console.log(md);
}
if(process.argv[2]==='child'){
  const path=process.argv[3],f=JSON.parse(readFileSync(path,'utf8')),start=performance.now();let result;
  for(let i=0;i<Number(process.argv[4]);i++)result=ts(f,path);
  console.log(JSON.stringify({workMs:performance.now()-start,result}));
}else report();
