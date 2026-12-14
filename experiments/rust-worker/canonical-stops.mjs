import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { resolve,join } from 'node:path';
import { audit } from './fixture-envelopes.mjs';
const output=resolve('rust-evidence-report');
const snapshot="SELECT COALESCE(jsonb_agg(to_jsonb(s)-'updated_at' ORDER BY service_date,journey_id,stop_sequence),'[]'::jsonb)::text AS snapshot FROM core.journey_stop s";
async function rows(pool){return JSON.parse((await pool.query(snapshot)).rows[0].snapshot);}
export async function canonicalStopsBenchmark(pool){
  const {reports:[report]}=audit('canonicalize',join(output,'canonical-create-fixture.json'),{options:[{limit:12}]});
  assert.deepEqual(report.errors,{});assert.equal(report.journeysCreated,12);
  const before=await rows(pool),expected=structuredClone(before),writes=[],changes=[];
  const {rows:journeys}=await pool.query("SELECT id::text,service_date::text,feed_version_id::text,source_trip_id,start_time,matching_method,matching_version FROM core.journey ORDER BY id");
  assert.equal(journeys.length,12);
  for(const j of journeys){
    const stops=before.filter(s=>String(s.journey_id)===j.id&&s.service_date===j.service_date);
    assert.equal(stops.length,13);
    const states=stops.map(s=>({
      stopSequence:s.stop_sequence,scheduledArrivalAt:Date.parse(s.scheduled_arrival_at),
      renfeArrivalAt:s.renfe_arrival_at===null?null:Date.parse(s.renfe_arrival_at),
      providedDelay:s.renfe_arrival_delay_seconds,derivedDelay:s.derived_delay_seconds,discrepancy:s.delay_discrepancy_seconds,
      firstPresenceAt:s.first_stopped_presence_at===null?null:Date.parse(s.first_stopped_presence_at),
      selectedDelay:s.selected_delay_seconds,selectedDelaySource:s.selected_delay_source,status:s.evidence_status,
      firstCapturedAt:s.evidence_first_captured_at===null?null:Date.parse(s.evidence_first_captured_at),
      selectedCapturedAt:s.evidence_selected_captured_at===null?null:Date.parse(s.evidence_selected_captured_at),
      selectedSourceAt:s.evidence_selected_source_at===null?null:Date.parse(s.evidence_selected_source_at),
      selectedIdempotencyKey:s.evidence_selected_idempotency_key,stopRelationship:s.stop_relationship
    }));
    const base={serviceDate:j.service_date,journeyId:j.id,states,algorithmVersion:'canonical-v1',repairVersion:0,matchingMethod:j.matching_method,matchingVersion:j.matching_version};
    const changed=structuredClone(base);
    let count=0;
    for(const s of changed.states)if(s.status==='reported_only'&&s.selectedDelaySource==='provided_delay'){
      assert.equal(s.selectedDelay,24);
      s.providedDelay++;s.selectedDelay++;count++;
      const row=expected.find(x=>String(x.journey_id)===j.id&&x.service_date===j.service_date&&x.stop_sequence===s.stopSequence);
      row.renfe_arrival_delay_seconds++;row.selected_delay_seconds++;
    }
    assert.equal(count,3);
    writes.push(base,changed,changed);changes.push(0,count,0);
  }
  const result=audit('canonical-stops',join(output,'canonical-stops-fixture.json'),{writes});
  assert.deepEqual(result,{changes,rows:expected},'complete stop writer and no-op contract');
  assert.deepEqual(await rows(pool),before,'audit transaction must roll back');
  writeFileSync(join(output,'canonical-stops-report.json'),JSON.stringify({changes},null,2));
  console.log('CANONICAL STOP WRITER CONTRACT OK');
}
