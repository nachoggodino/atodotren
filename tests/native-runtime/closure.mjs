import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { resolve,join } from 'node:path';
const output=resolve('rust-evidence-report'),binary=resolve('crates/worker-native/target/release/atodotren-native');
async function snapshot(pool){
 const out={};
 for(const [key,sql] of [
  ['journeys',"SELECT COALESCE(jsonb_agg(to_jsonb(j)-'updated_at' ORDER BY service_date,id),'[]'::jsonb)::text AS snapshot FROM core.journey j"],
  ['stops',"SELECT COALESCE(jsonb_agg(to_jsonb(s)-'updated_at' ORDER BY service_date,journey_id,stop_sequence),'[]'::jsonb)::text AS snapshot FROM core.journey_stop s"]
 ])out[key]=JSON.parse((await pool.query(sql)).rows[0].snapshot);
 return out;
}
export async function closureBenchmark(pool){
 const rows=(await pool.query("SELECT service_date::text,id::text,scheduled_start_at,scheduled_end_at FROM core.journey WHERE finalized_at IS NULL ORDER BY scheduled_end_at,id")).rows;
 assert.ok(rows.length>=12);
 const date=rows[0].service_date;
 assert.ok(rows.every(j=>j.service_date===date),'fixture must cover one service day');
 // The journey with outstanding evidence must not close even after its schedule.
 await pool.query("UPDATE core.journey SET evidence_version=NULL WHERE service_date=$1::date AND id=$2",[date,rows[0].id]);
 const early=new Date(Math.min(...rows.map(j=>j.scheduled_start_at.getTime()))-1000).toISOString();
 const late=new Date(Math.max(...rows.map(j=>j.scheduled_end_at.getTime()))+3*3600000).toISOString();
 const before=await snapshot(pool),expected=structuredClone(before);
 const finalized=JSON.parse((await pool.query("SELECT to_jsonb($1::timestamptz)::text AS value",[late])).rows[0].value);
 // Expected state is constructed from the scenario: every eligible journey
 // except the explicitly dirty one closes, in two limited batches.
 const batches=[[],rows.slice(1,5),rows.slice(5),[]];
 expected.reports=batches.map(batch=>{
  const statuses={pending:0,reported_only:0,observed_presence:0,skipped:0,canceled:0,missing_evidence:0};
  for(const row of batch){
   const journey=expected.journeys.find(j=>String(j.id)===row.id&&j.service_date===date);
   assert.ok(journey);
   journey.finalized_at=finalized;
   journey.lifecycle_status='closed';
   journey.revision+=1;
   for(const stop of expected.stops.filter(s=>String(s.journey_id)===row.id&&s.service_date===date)){
    stop.finalized_at=finalized;
    if(stop.evidence_status==='pending')stop.evidence_status='missing_evidence';
    statuses[stop.evidence_status]++;
   }
  }
  return {journeysClosed:batch.length,statuses,errors:{}};
 });
 const file=join(output,'closure-fixture.json');
 writeFileSync(file,JSON.stringify({options:[{now:early,serviceDate:date,limit:100},{now:late,serviceDate:date,limit:4},{now:late,serviceDate:date,limit:100},{now:late,serviceDate:date,limit:100}]}));
 const run=spawnSync(binary,['close-journeys',file,'1'],{encoding:'utf8',timeout:120000,maxBuffer:64*1024*1024});
 assert.equal(run.status,0,run.error?.message??run.stderr);
 const {result}=JSON.parse(run.stdout);
 assert.deepEqual(result,expected,'complete closure contract');
 assert.deepEqual(result.reports.map(r=>r.journeysClosed),[0,4,rows.length-5,0]);
 assert.ok(result.stops.some(s=>s.evidence_status==='missing_evidence'));
 assert.deepEqual(await snapshot(pool),before,'audit transaction must roll back');
 writeFileSync(join(output,'closure-report.json'),JSON.stringify(result.reports,null,2));
 console.log('JOURNEY CLOSURE CONTRACT OK');
}
