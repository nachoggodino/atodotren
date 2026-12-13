import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join,resolve } from 'node:path';
import { IncidentTracker,PostgresIncidentStore } from '../../packages/gtfs-realtime/dist/alerts.js';
const binary=resolve('experiments/rust-worker/lab/target/release/atodotren-rust-lab');
const snapshot="SELECT COALESCE(jsonb_agg(jsonb_build_object('key',incident_key,'open',is_open,'count',occurrence_count,'notified',last_notified_at IS NOT NULL,'details',details) ORDER BY incident_key),'[]'::jsonb)::text AS snapshot FROM operations.notification_incident WHERE incident_key LIKE 'native-fixture.%'";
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
 return {channels:2,observations};
}
export async function incidentsBenchmark(pool,output){
 const f=fixture(),file=join(output,'incidents-fixture.json');writeFileSync(file,JSON.stringify(f));
 const db=await pool.connect();let expected;
 try{
  await db.query('BEGIN');
  let o,deliveries;
  const proxy={query:async(sql,args)=>{
   const q=sql.trim(),action=q.startsWith('SELECT')?'read':q.startsWith('INSERT')?'save':q.includes('SET\n        last_notified_at')?'mark':'close';
   if(o.fault===action)throw Error('fixture error');
   if(o.fault==='zero-'+action)return {rowCount:0,rows:[]};
   return db.query(sql,args);
  }};
  const make=()=>new IncidentTracker({store:new PostgresIncidentStore(proxy),transports:[0,1].map(channel=>({name:'fixture-'+channel,send:async m=>{
   const success=!(o.failChannels??[]).includes(channel);deliveries.push({channel,recovery:m.recovery,success});if(!success)throw Error('fixture delivery failure');
  }}))});
  let tracker=make();const observations=[];
  for(o of f.observations){if(o.restart)tracker=make();deliveries=[];observations.push({disposition:await tracker.observe(o),deliveries});}
  expected={observations,rows:JSON.parse((await db.query(snapshot)).rows[0].snapshot)};
  await db.query('ROLLBACK');
 }finally{db.release();}
 const r=spawnSync(binary,['incidents',file,'1'],{encoding:'utf8',timeout:30000});
 assert.equal(r.status,0,r.stderr);
 const native=JSON.parse(r.stdout);
 assert.deepEqual(native.result,expected);
 assert.equal(expected.observations[0].deliveries.length,0);
 assert.equal(expected.observations[1].deliveries.length,0);
 assert.equal(expected.observations[6].deliveries.length,0);
 assert.ok(expected.rows.every(r=>!r.open));
 assert.equal((await pool.query("SELECT count(*)::int AS n FROM operations.notification_incident WHERE incident_key LIKE 'native-fixture.%'")).rows[0].n,0);
 writeFileSync(join(output,'incidents-report.json'),JSON.stringify(native,null,2));
 console.log('PERSISTED INCIDENT EPISODES AND PARTIAL DELIVERY PARITY OK '+f.observations.length);
 return native;
}
