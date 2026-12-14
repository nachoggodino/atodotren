import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join,resolve } from 'node:path';
const binary=resolve('crates/worker-native/target/release/atodotren-native');
function fixture(){
 const observations=[];
 const add=(name,active,extra={})=>observations.push({incidentKey:'native-fixture.'+name,active,threshold:3,title:'Fixture',body:name,...extra});
 add('threshold',true);add('threshold',true);add('threshold',false);
 add('threshold',true);add('threshold',true);add('threshold',true);add('threshold',true,{restart:true});add('threshold',false);add('threshold',false,{restart:true});
 add('partial',true,{threshold:1,failChannels:[1]});add('partial',true,{threshold:1});add('partial',false,{failChannels:[0]});add('partial',false);
 add('marker',true,{threshold:1,fault:'zero-mark'});add('marker',true,{threshold:1});add('marker',false,{fault:'close'});add('marker',false);add('marker',false,{restart:true});
 add('save',true,{threshold:1,fault:'save'});add('save',true,{threshold:1,fault:'zero-save'});add('save',true,{threshold:1});add('save',false);
 add('hysteresis',true,{threshold:1});add('hysteresis',false,{recoveryObserved:false,recoveryThreshold:2});add('hysteresis',false,{recoveryObserved:true,recoveryThreshold:2});add('hysteresis',false,{recoveryObserved:false,recoveryThreshold:2});add('hysteresis',false,{recoveryObserved:true,recoveryThreshold:2});add('hysteresis',false,{recoveryObserved:true,recoveryThreshold:2});
 add('partial-recovery',true,{threshold:1,failChannels:[1]});add('partial-recovery',false);
 add('neutral',true,{threshold:1,fault:'mark'});add('neutral',false,{recoveryObserved:false});add('neutral',false,{fault:'zero-close'});add('neutral',false);add('neutral',false,{restart:true});
 add('neutral',true);add('neutral',false);
 return {channels:2,observations};
}
export async function incidentsBenchmark(pool,output){
 const f=fixture(),file=join(output,'incidents-fixture.json');writeFileSync(file,JSON.stringify(f));
 // Explicit external contract: each observation's disposition and exact
 // delivery attempts, including failed writes, restart and per-channel retries.
 const attempt=(channel,recovery,success=true)=>({channel,recovery,success});
 const active=[attempt(0,false),attempt(1,false)];
 const recovery=[attempt(0,true),attempt(1,true)];
 const partial=[attempt(0,false),attempt(1,false,false)];
 const row=(disposition,deliveries=[])=>({disposition,deliveries});
 const observations=[
  // Threshold: recover before notification, then notify once and restart.
  row('opened'),row('opened'),row('recovered'),
  row('opened'),row('opened'),row('notified',active),row('opened'),row('recovered',recovery),row('none'),
  // Partial transport failure: retry only the unsuccessful channel.
  row('opened',partial),row('notified',[attempt(1,false)]),
  row('opened',[attempt(0,true,false),attempt(1,true)]),row('recovered',[attempt(0,true)]),
  // Delivery marker and close write failure must not duplicate delivery.
  row('opened',active),row('notified'),row('opened',recovery),row('recovered'),row('none'),
  // Failed/zero-row save: do not deliver before durable persistence.
  row('opened'),row('opened'),row('notified',active),row('recovered',recovery),
  // Hysteresis: ambiguous recovery resets the consecutive count.
  row('notified',active),row('opened'),row('opened'),row('opened'),row('opened'),row('recovered',recovery),
  // Recovery is sent only to the channel that received the active episode.
  row('opened',partial),row('recovered',[attempt(0,true)]),
  // Retry a failed marker on a neutral observation, then a failed close.
  // Reopening below the threshold must clear the prior notification marker.
  row('opened',active),row('opened'),row('opened',recovery),row('recovered'),row('none'),
  row('opened'),row('recovered'),
 ];
 const rows=[
  ['hysteresis',1,true],['marker',2,true],['neutral',1,false],['partial',2,true],
  ['partial-recovery',1,false],['save',3,true],['threshold',4,true],
 ].map(([name,count,notified])=>({key:'native-fixture.'+name,open:false,count,notified,details:{title:'Fixture',body:name}}));
 const expected={observations,rows};
 const r=spawnSync(binary,['incidents',file,'1'],{encoding:'utf8',timeout:30000});
 assert.equal(r.status,0,r.stderr);
 const native=JSON.parse(r.stdout);
 assert.deepEqual(native.result,expected);
 assert.equal((await pool.query("SELECT count(*)::int AS n FROM operations.notification_incident WHERE incident_key LIKE 'native-fixture.%'")).rows[0].n,0);
 writeFileSync(join(output,'incidents-report.json'),JSON.stringify(native,null,2));
 console.log('PERSISTED INCIDENT EPISODES AND PARTIAL DELIVERY CONTRACT OK '+f.observations.length);
 return native;
}
