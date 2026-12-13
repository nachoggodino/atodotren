//! Canonical stop writer uses the existing bounded update and no-op guard.
use postgres::{GenericClient,Statement};
use serde_json::{Value,json};
use chrono::{DateTime,Utc,SecondsFormat};
type Result<T>=std::result::Result<T,Box<dyn std::error::Error>>;
const SQL:&str=include_str!("sql/canonical-stops.sql");
fn instant(v:&Value)->Result<Value>{
 if v.is_null(){return Ok(Value::Null)}
 let ms=v.as_i64().ok_or("invalid canonical timestamp")?;
 Ok(json!(DateTime::<Utc>::from_timestamp_millis(ms).ok_or("timestamp out of range")?.to_rfc3339_opts(SecondsFormat::Millis,true)))
}
pub fn persist_stops(tx:&mut impl GenericClient,j:&Value)->Result<u64>{
 let stmt=tx.prepare(SQL)?;persist_prepared(tx,&stmt,j)
}
fn persist_prepared(tx:&mut impl GenericClient,stmt:&Statement,j:&Value)->Result<u64>{
 let day=j["serviceDate"].as_str().ok_or("serviceDate")?;
 let id=j["journeyId"].as_str().ok_or("journeyId")?;
 let states=j["states"].as_array().ok_or("states")?;
 let mut total=0;
 for chunk in states.chunks(128){
  let mut records=Vec::with_capacity(chunk.len());
  for s in chunk{
   records.push(json!({"stop_sequence":s["stopSequence"],"renfe_arrival_at":instant(&s["renfeArrivalAt"])?,
    "renfe_arrival_delay_seconds":s["providedDelay"],"derived_delay_seconds":s["derivedDelay"],"delay_discrepancy_seconds":s["discrepancy"],
    "first_stopped_presence_at":instant(&s["firstPresenceAt"])?,"selected_delay_seconds":s["selectedDelay"],"selected_delay_source":s["selectedDelaySource"],
    "evidence_status":s["status"],"evidence_first_captured_at":instant(&s["firstCapturedAt"])?,
    "evidence_selected_captured_at":instant(&s["selectedCapturedAt"])?,"evidence_selected_source_at":instant(&s["selectedSourceAt"])?,
    "evidence_selected_idempotency_key":s["selectedIdempotencyKey"],"stop_relationship":s["stopRelationship"],
    "canonical_algorithm_version":j["algorithmVersion"],"repair_version":j["repairVersion"],"matching_method":j["matchingMethod"],"matching_version":j["matchingVersion"]}));
  }
  total+=tx.execute(stmt,&[&day,&id,&serde_json::to_string(&records)?])?;
 }
 Ok(total)
}
const SNAPSHOT:&str="SELECT COALESCE(jsonb_agg(to_jsonb(s)-'updated_at' ORDER BY service_date,journey_id,stop_sequence),'[]'::jsonb)::text FROM core.journey_stop s";
pub fn run(f:&Value)->Result<Value>{
 let mut pg=crate::evidence_writer::connect_local()?;let mut tx=pg.transaction()?;
 let stmt=tx.prepare(SQL)?;
 let mut changes=Vec::new();
 for j in f["writes"].as_array().ok_or("writes")?{changes.push(persist_prepared(&mut tx,&stmt,j)?);}
 let rows:Value=serde_json::from_str(&tx.query_one(SNAPSHOT,&[])?.get::<_,String>(0))?;
 tx.rollback()?;Ok(json!({"changes":changes,"rows":rows}))
}
