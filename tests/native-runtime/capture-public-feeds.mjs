// Capture bounded public Renfe data only, once per interval. No credentials,
// production environment, DB connection, private archive or alert delivery.
import assert from 'node:assert/strict';
import { mkdir,writeFile,rename,stat,readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join,resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { Transform,Readable } from 'node:stream';
import { RENFE_STATIC_URL } from '@atodotren/gtfs-static';
const dest=resolve(process.argv[2]??'');
assert.ok(process.argv[2],'provide a new private capture directory');
await mkdir(dest,{mode:0o700});
const endpoints={trip_updates:'https://gtfsrt.renfe.com/trip_updates.pb',vehicle_positions:'https://gtfsrt.renfe.com/vehicle_positions.pb',service_alerts:'https://gtfsrt.renfe.com/alerts.pb'};
async function get(url,file,max,timeout){
 let target=new URL(url),response;
 const allowed=target.hostname;
 const signal=AbortSignal.timeout(timeout);
 for(let redirects=0;redirects<=3;redirects++){
  assert.equal(target.protocol,'https:');assert.equal(target.hostname,allowed);assert.ok(!target.port||target.port==='443');
  assert.ok(!target.username&&!target.password);
  response=await fetch(target,{redirect:'manual',signal,headers:{accept:'application/octet-stream, application/x-protobuf, application/zip'}});
  if(response.status>=300&&response.status<400){
   const location=response.headers.get('location');await response.body?.cancel();
   assert.ok(location&&redirects<3,'redirect limit');target=new URL(location,target);continue;
  }
  break;
 }
 assert.equal(response.status,200,'public source HTTP status '+response.status);
 assert.ok(response.body,'empty HTTP body');
 const length=Number(response.headers.get('content-length'));assert.ok(!Number.isFinite(length)||length<=max);
 let bytes=0;const hash=createHash('sha256');
 const limit=new Transform({transform(chunk,encoding,callback){bytes+=chunk.length;if(bytes>max)return callback(Error('public feed exceeds byte limit'));hash.update(chunk);callback(null,chunk);}});
 const temp=join(dest,file+'.part');
 await pipeline(Readable.fromWeb(response.body),limit,createWriteStream(temp,{flags:'wx',mode:0o600}));
 assert.ok(bytes>0);await rename(temp,join(dest,file));assert.equal((await stat(join(dest,file))).size,bytes);
 return {file,bytes,sha256:hash.digest('hex'),capturedAt:new Date().toISOString()};
}
// Scan only the documented protobuf fields, returning aggregate counts (no raw payloads).
function* fields(buffer) {
 let offset=0;
 function varint(){let value=0n;for(let shift=0n;shift<70n;shift+=7n){if(offset>=buffer.length)throw Error("truncated protobuf");const b=buffer[offset++];value|=BigInt(b&127)<<shift;if(!(b&128))return value;}throw Error("oversized protobuf varint");}
 while(offset<buffer.length){
  const key=Number(varint()),field=key>>>3,wire=key&7;
  if(wire===0){varint();continue;}
  let size;
  if(wire===2)size=Number(varint());else if(wire===1)size=8;else if(wire===5)size=4;else throw Error("unsupported protobuf wire type");
  if(!Number.isSafeInteger(size)||size<0||offset+size>buffer.length)throw Error("truncated protobuf field");
  if(wire===2)yield [field,buffer.subarray(offset,offset+size)];
  offset+=size;
 }
}
function assignedStopCoverage(buffer){
 let tripUpdates=0,stopUpdates=0,assignedStops=0;
 for(const [entityTag,entity] of fields(buffer))if(entityTag===2)
  for(const [tripTag,trip] of fields(entity))if(tripTag===3){
   tripUpdates++;
   for(const [stopTag,stop] of fields(trip))if(stopTag===2){
    stopUpdates++;
    if([...fields(stop)].some(([tag,properties])=>tag===6&&[...fields(properties)].some(([idTag,id])=>idTag===1&&id.length>0)))assignedStops++;
   }
  }
 return {tripUpdates,stopUpdates,assignedStops};
}
function vehicleLabelCoverage(buffer){
 let vehicles=0,labels=0,platformMarkers=0,markersWithStop=0;
 for(const [entityTag,entity] of fields(buffer))if(entityTag===2)
  for(const [vehicleTag,vehicle] of fields(entity))if(vehicleTag===4){
   vehicles++;
   const vehicleFields=[...fields(vehicle)];
   const descriptor=vehicleFields.find(([tag])=>tag===8)?.[1];
   const label=descriptor&&[...fields(descriptor)].find(([tag])=>tag===2)?.[1];
   if(label&&label.length>0){
    labels++;
    if(label.toString('utf8').includes('-PLATF.(')){
     platformMarkers++;
     if(vehicleFields.some(([tag,stopId])=>tag===7&&stopId.length>0))markersWithStop++;
    }
   }
  }
 return {vehicles,labels,platformMarkers,markersWithStop};
}
const manifest={version:1,static:{source:RENFE_STATIC_URL,...await get(RENFE_STATIC_URL,'static.zip',256*1024*1024,120000)},feeds:[]};
for(let cycle=0;cycle<3;cycle++){
 for(const [kind,url] of Object.entries(endpoints)){
  const file=manifest.feeds.length+'.pb',capture=await get(url,file,32*1024*1024,30000);
  manifest.feeds.push({kind,...capture,outage:false});
  if(kind==="trip_updates")console.log("PUBLIC FEED PLATFORM COVERAGE "+JSON.stringify({cycle,...assignedStopCoverage(await readFile(join(dest,file)))}));
  if(kind==="vehicle_positions")console.log("PUBLIC FEED VEHICLE LABEL COVERAGE "+JSON.stringify({cycle,...vehicleLabelCoverage(await readFile(join(dest,file)))}));
 }
 if(cycle<2)await sleep(30000);
}
await writeFile(join(dest,'fixture.json'),JSON.stringify(manifest,null,2),{flag:'wx',mode:0o600});
console.log('PUBLIC FEED CAPTURE COMPLETE '+JSON.stringify({staticChecksum:manifest.static.sha256,feeds:manifest.feeds.length,bytes:manifest.feeds.reduce((n,f)=>n+f.bytes,0)}));
