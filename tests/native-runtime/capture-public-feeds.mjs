// Capture bounded public Renfe data only, once per interval. No credentials,
// production environment, DB connection, private archive or alert delivery.
import assert from 'node:assert/strict';
import { mkdir,writeFile,rename,stat } from 'node:fs/promises';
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
const manifest={version:1,static:{source:RENFE_STATIC_URL,...await get(RENFE_STATIC_URL,'static.zip',256*1024*1024,120000)},feeds:[]};
for(let cycle=0;cycle<3;cycle++){
 for(const [kind,url] of Object.entries(endpoints)){
  const file=manifest.feeds.length+'.pb',capture=await get(url,file,32*1024*1024,30000);
  manifest.feeds.push({kind,...capture,outage:false});
 }
 if(cycle<2)await sleep(30000);
}
await writeFile(join(dest,'fixture.json'),JSON.stringify(manifest,null,2),{flag:'wx',mode:0o600});
console.log('PUBLIC FEED CAPTURE COMPLETE '+JSON.stringify({staticChecksum:manifest.static.sha256,feeds:manifest.feeds.length,bytes:manifest.feeds.reduce((n,f)=>n+f.bytes,0)}));
