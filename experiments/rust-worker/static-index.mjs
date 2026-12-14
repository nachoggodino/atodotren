import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync,writeFileSync } from 'node:fs';
import { mkdtemp,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve,join } from 'node:path';
import { prepareDatabase,workerPool,importFixture,shiftDate } from '../../tests/helpers/resource-audit-workload.mjs';
const output=resolve('rust-static-report'),binary=resolve('crates/worker-native/target/release/atodotren-native');
function sortIndex(i){
  i.candidates.sort((a,b)=>a.fixtureId.localeCompare(b.fixtureId));
  for(const c of i.candidates)if(c.serviceDates)c.serviceDates.sort();
  i.incompleteLookupKeys.sort();return i;
}
// Construct the expected complete index from the published fixture timetable,
// using SQL only to obtain the opaque identifiers assigned by static import.
async function expectedIndex(pool,date,n){
  const {rows:[version]}=await pool.query("SELECT id::text AS active, previous_feed_version_id::text AS previous FROM gtfs_static.current_feed_version WHERE network_slug='madrid'");
  assert.ok(version.active&&version.previous&&version.active!==version.previous);
  const versions=[{id:version.active,position:'active',offset:1},{id:version.previous,position:'previous',offset:0}];
  const maps=new Map();
  for(const {id} of versions){
    const {rows:[route]}=await pool.query("SELECT line_id::text AS line FROM gtfs_static.route_line_map WHERE feed_version_id=$1 AND route_id='10T0001C1'",[id]);
    const {rows:[pattern]}=await pool.query("SELECT branch_id::text AS branch, service_pattern_id::text AS pattern FROM gtfs_static.trip_pattern_map WHERE feed_version_id=$1 AND trip_id='10TRIP-METER-0000'",[id]);
    const {rows:stations}=await pool.query("SELECT stop_id,station_id::text AS station FROM gtfs_static.stop_station_map WHERE feed_version_id=$1 AND stop_id IN ('10STOP-A','10STOP-B','10STOP-C')",[id]);
    assert.ok(route?.line&&pattern?.branch&&pattern?.pattern);
    assert.equal(stations.length,3);
    maps.set(id,{...route,...pattern,stations:Object.fromEntries(stations.map(x=>[x.stop_id,x.station]))});
  }
  const candidate=(v,i,days)=>{
    const map=maps.get(v.id),tripId='10TRIP-METER-'+String(i).padStart(4,'0'),first=18000+i*45+v.offset;
    return {feedVersionId:v.id,versionPosition:v.position,tripId,routeId:'10T0001C1',serviceId:'ALL',
      lineId:map.line,branchId:map.branch,servicePatternId:map.pattern,fixtureId:JSON.stringify([v.id,tripId]),
      firstTimeSeconds:first,shapeId:'10SHAPE-A',serviceDates:days,
      stops:Array.from({length:13},(_,j)=>{
        const stopId=j===12?'10STOP-B':['10STOP-A','10STOP-B','10STOP-C'][j%3];
        return {stopSequence:j+1,stopId,stationId:map.stations[stopId],arrivalSeconds:first+j*120};
      })};
  };
  const base=Array.from({length:n},(_,i)=>320+i);
  const days=[shiftDate(date,-1),date],nextDays=[date,shiftDate(date,1)];
  const active=maps.get(version.active);
  const index=(ids,{fallback=false,incomplete=[],includeFirst=false,serviceDates=days}={})=>{
    const candidates=versions.flatMap(v=>ids.map(i=>candidate(v,i,serviceDates)));
    if(includeFirst)candidates.push(candidate(versions[1],0,serviceDates)); // 05:00:00 only in previous version
    return {index:sortIndex({versionIdentity:{activeFeedVersionId:version.active,previousFeedVersionId:version.previous},
      candidates,alertRoutes:{'10T0001C1':{feedVersionId:version.active,lineId:active.line}},
      alertStops:{'10STOP-A':{feedVersionId:version.active,stationId:active.stations['10STOP-A']}},
      incompleteLookupKeys:incomplete}),fallback};
  };
  const extended=[...base,900];
  return [
    {error:true},index([]),index(base),index(base),
    index(base,{fallback:true,incomplete:[JSON.stringify(['trip','10TRIP-METER-0900'])]}),
    index(extended),index(extended,{includeFirst:true}),index(extended,{includeFirst:true}),
    index(extended,{includeFirst:true}),index(extended,{includeFirst:true,fallback:true}),
    index(extended,{includeFirst:true,serviceDates:nextDays}),
    index(extended,{includeFirst:true,fallback:true,incomplete:[JSON.stringify(['route','missing-route']),JSON.stringify(['stop','missing-stop'])]}),
  ];
}
function runNative(file){
  const r=spawnSync(binary,['static-index',file,'1'],{encoding:'utf8',timeout:240000,maxBuffer:64*1024*1024});
  assert.equal(r.status,0,r.error?.message??r.stderr);
  const {result}=JSON.parse(r.stdout);
  for(const x of result)if(x.index)sortIndex(x.index);
  return result;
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
  const cases=[];
  try{
    await importFixture(pool,dir);
    await importFixture(pool,dir,'next');
    const date=(await admin.query('SELECT current_date::text AS date')).rows[0].date;
    for(const n of [12,120]){
      const file=join(output,'fixture-'+n+'.json');
      writeFileSync(file,JSON.stringify(fixture(date,n)));
      const result=runNative(file),expected=await expectedIndex(pool,date,n);
      assert.equal(result.length,expected.length);
      for(const [i,contract] of expected.entries())assert.deepEqual(result[i],contract,'static index contract '+n+' request '+i);
      cases.push({trains:n,requests:result.length});
      console.log('STATIC CACHE CONTRACT OK '+n);
    }
    writeFileSync(join(output,'report.json'),JSON.stringify(cases,null,2));
  }finally{await pool.end();await admin.end();await rm(dir,{recursive:true,force:true});}
}
await report();
