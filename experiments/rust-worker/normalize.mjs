import { assertNativeContract, contractDigest } from '../../tests/helpers/native-contract-digest.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync,writeFileSync,readFileSync,appendFileSync } from 'node:fs';
import { resolve,join } from 'node:path';
import GtfsRealtimeBindings from 'gtfs-realtime-bindings';
const {transit_realtime:pb}=GtfsRealtimeBindings;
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
function execute(v,path,repeats,tag){
  const time=join(output,tag+'.time'),args=[binary,v==='rust-stream'?'normalize-stream':'normalize',path,String(repeats)];
  const r=spawnSync('/usr/bin/time',['-f','%U %S %M %e','-o',time,...args],{encoding:'utf8',timeout:240000,maxBuffer:64*1024*1024});
  assert.equal(r.status,0,r.error?.message??r.stderr);
  const {result,workMs}=JSON.parse(r.stdout),[u,s,rss,wall]=readFileSync(time,'utf8').trim().split(/\s+/).map(Number);
  return {result,workMs,cpuMs:(u+s)*1000,rssMiB:rss/1024,wall};
}
// Extended service days and the two independent anomaly thresholds used to
// be asserted only by the retired TypeScript unit tests.
function historicalDateContract(){
  const dir=join(output,'historical-dates');
  mkdirSync(dir,{recursive:true});
  const day='2026-08-17',trip={tripId:'10T1',routeId:'10R1'};
  const candidates=[{fixtureId:'historical',versionPosition:'active',...trip,
    firstTimeSeconds:90000,serviceDates:[day],feedVersionId:'10',serviceId:'daily',
    lineId:'1',branchId:'2',servicePatternId:'3',shapeId:'shape-1',
    stops:[{stopSequence:1,stopId:'A',stationId:'100',arrivalSeconds:90000},
      {stopSequence:2,stopId:'B',stationId:'101',arrivalSeconds:90600}]}];
  const feeds=[];
  const seconds=v=>Date.parse(v)/1000;
  function add(kind,at,entity){
    const file=feeds.length+'.pb',capturedAt=new Date(at).toISOString();
    writeFileSync(join(dir,file),pb.FeedMessage.encode({
      header:{gtfsRealtimeVersion:'2.0',timestamp:seconds(at)},entity:[entity]
    }).finish());
    feeds.push({file,kind,capturedAt});
  }
  const inferredAt='2026-08-17T22:59:30Z',arrival='2026-08-17T23:00:30Z';
  add('trip_updates',inferredAt,{id:'tu-inferred',tripUpdate:{trip,timestamp:seconds(inferredAt),
    stopTimeUpdate:[{stopSequence:1,stopId:'A',arrival:{time:seconds(arrival),delay:30}}]}});
  add('vehicle_positions',arrival,{id:'vp-inferred',vehicle:{trip,vehicle:{id:'vehicle-inferred'},
    timestamp:seconds(arrival),currentStatus:1,currentStopSequence:1,stopId:'A'}});
  const scenarios=[
    {at:'2026-08-17T03:00:00Z',arrival:'2026-08-18T05:00:00Z',delay:-64800,anomaly:true},
    {at:inferredAt,arrival,delay:30},
    {at:inferredAt,arrival,delay:-86370},
    {at:'2026-08-17T03:00:00Z',arrival:'2026-08-18T05:00:00Z',delay:21600},
    {at:'2026-08-17T03:00:00Z',arrival:'2026-08-17T23:00:00Z',delay:-86400}
  ];
  for(const [i,s] of scenarios.entries())add('trip_updates',s.at,{id:'quality-'+i,tripUpdate:{
    trip:{...trip,startDate:'20260817'},timestamp:seconds(s.at),
    stopTimeUpdate:[{stopSequence:1,stopId:'A',arrival:{time:seconds(s.arrival),delay:s.delay}}]
  }});
  const path=join(dir,'fixture.json');
  writeFileSync(path,JSON.stringify({candidates,feeds}));
  const {result}=execute('rust',path,1,'historical-date-contract');
  assert.equal(result.length,feeds.length);
  const prediction=result[0].ok.operations.find(o=>o.kind==='stop_evidence');
  assert.equal(prediction.serviceDate,day);assert.equal(prediction.startDateSource,'inferred');
  assert.match(prediction.evidenceKey,/:2026-08-17:/);
  const presence=result[1].ok.operations.find(o=>o.kind==='stop_evidence');
  assert.equal(presence.classification,'observed_presence');
  assert.equal(presence.serviceDate,day);assert.equal(presence.startDateSource,'inferred');
  assert.equal(presence.arrivalTime,undefined);
  assert.equal(result[1].ok.operations.find(o=>o.kind==='vehicle_state').serviceDate,day);
  for(const [i,s] of scenarios.entries()){
    const batch=result[i+2].ok;
    assert.equal(batch.invalidCount,0);assert.equal(batch.matchedMadridCount,1);
    assert.equal(batch.operations.filter(o=>o.kind==='stop_evidence').length,1);
    const anomalies=batch.operations.filter(o=>o.kind==='quarantine');
    assert.equal(anomalies.length,s.anomaly?1:0);
    if(s.anomaly){
      assert.equal(anomalies[0].reasonCode,'quality.arrival_time_far_future');
      assert.deepEqual(anomalies[0].diagnosticFields,{arrivalLeadSeconds:93600,derivedDelaySeconds:21600,
        providedDelaySeconds:-64800,discrepancySeconds:-86400});
    }
  }
  console.log('EXTENDED SERVICE DATE AND ARRIVAL QUALITY CONTRACT OK');
}
function report(){
  mkdirSync(output,{recursive:true});const data=[];
  historicalDateContract();
  for(const [n,repeats,edge] of [[12,1,true],[120,6,false],[1200,2,false]]){
    const path=fixture(join(output,'fixture-'+n),n,edge);
    for(let i=0;i<3;i++){
      const full=execute('rust',path,repeats,n+'-'+i+'-rust');
      const stream=execute('rust-stream',path,repeats,n+'-'+i+'-rust-stream');
      assertNativeContract('normalize',n,full.result);
      assertNativeContract('normalize',n,stream.result,true);
      assert.deepEqual(stream.result,full.result.map(contractDigest),'streamed and full normalization must agree');
      const {result:fullResult,...fullMetrics}=full;
      const {result:streamResult,...streamMetrics}=stream;
      data.push({n,repeats,v:'rust',...fullMetrics,sha256:contractDigest(fullResult)},{n,repeats,v:'rust-stream',...streamMetrics,sha256:contractDigest(streamResult)});
    }
    console.log('NORMALIZATION CONTRACT OK '+n);
  }
  const lines=['# Native decode + match + normalize','','The streamed variant releases each completed feed; frozen full and stream contracts and their exact agreement are mandatory.','','| Trains | Runtime | CPU ms | Peak RSS MiB | Work ms |','|---:|---|---:|---:|---:|'];
  for(const n of [120,1200])for(const v of ['rust','rust-stream']){const xs=data.filter(x=>x.n===n&&x.v===v),med=k=>xs.map(x=>x[k]).sort((a,b)=>a-b)[1];lines.push('| '+[n,v,med('cpuMs').toFixed(0),med('rssMiB').toFixed(2),med('workMs').toFixed(2)].join(' | ')+' |');}
  const md=lines.join('\n')+'\n';writeFileSync(join(output,'report.md'),md);writeFileSync(join(output,'report.json'),JSON.stringify(data,null,2));if(process.env.GITHUB_STEP_SUMMARY)appendFileSync(process.env.GITHUB_STEP_SUMMARY,md);console.log(md);
}
report();
