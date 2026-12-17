//! Native port of persistBatch with the original SQL conflict rules.
//! The lab driver permits only the disposable local audit database.
use crate::{evidence_writer,normalizer::{canonical,checksum},payload_codec::filtered_payload_json};
use postgres::{GenericClient,ToStatement,types::ToSql};
use serde_json::{Value,json};
use flate2::{write::GzEncoder,Compression};
use std::io::Write;
type Result<T>=std::result::Result<T,Box<dyn std::error::Error>>;
const VEHICLE:&str=include_str!("sql/vehicle.sql");
const ALERT:&str=include_str!("sql/alert.sql");
const TARGET:&str=include_str!("sql/target.sql");
const QUARANTINE:&str=include_str!("sql/quarantine.sql");
const POLL:&str=include_str!("sql/poll.sql");
const PAYLOAD:&str=include_str!("sql/payload.sql");
fn bind<S:ToStatement+?Sized>(tx:&mut impl GenericClient,sql:&S,v:&Value,keys:&[&str])->Result<u64>{
 let params:Vec<Option<String>>=keys.iter().map(|k|match &v[*k]{Value::Null=>None,Value::String(s)=>Some(s.clone()),Value::Number(_)=>Some(canonical(&v[*k])),other=>Some(other.to_string())}).collect();
 let refs=params.iter().map(|v|v as &(dyn ToSql+Sync)).collect::<Vec<_>>();
 Ok(tx.execute(sql,&refs)?)
}
fn insert_payload(tx:&mut impl GenericClient,b:&Value)->Result<()>{
 let entities=b["filteredEntities"].as_array().ok_or("filteredEntities")?;
 if entities.is_empty(){return Ok(())}
 let kind=b["feedKind"].as_str().ok_or("kind")?;
 if !["trip_updates","vehicle_positions","service_alerts"].contains(&kind){return Err("unknown feed".into())}
 let payload=filtered_payload_json(b);
 let content=checksum(&json!(payload));
 let id=checksum(&json!([b["feedKind"],b["capturedAt"],content]));
 let mut encoder=GzEncoder::new(Vec::new(),Compression::new(6));encoder.write_all(payload.as_bytes())?;
 let zipped=encoder.finish()?;
 let mut hex=String::from("\\x");for byte in zipped{use std::fmt::Write;write!(&mut hex,"{byte:02x}")?;}
 let v=json!({"capturedAt":b["capturedAt"],"idempotencyKey":id,"feedKind":b["feedKind"],"headerTimestamp":b["headerTimestamp"],"contentChecksum":content,"codecVersion":"madrid-json-gzip-v1","compressedPayload":hex,"uncompressedBytes":payload.len(),"entityCount":entities.len()});
 bind(tx,PAYLOAD,&v,&["capturedAt","idempotencyKey","feedKind","headerTimestamp","contentChecksum","codecVersion","compressedPayload","uncompressedBytes","entityCount"])?;Ok(())
}
pub fn persist_batch(tx:&mut impl GenericClient,poll:&Value,batch:Option<&Value>)->Result<Value>{
 let began=std::time::Instant::now();
 let at=poll["capturedAt"].as_str().ok_or("capture")?;
 let day=at.get(..10).ok_or("date")?;
 tx.execute("SELECT ingest.ensure_realtime_partitions($1::text::date)",&[&day])?;
 let (mut inserted,mut repeated,mut vehicles,mut alerts,mut quarantine)=(0,0,0,0,0);
 if let Some(b)=batch{
  insert_payload(tx,b)?;
  let accept=tx.prepare(evidence_writer::ACCEPT)?;
  let mut pending=Vec::with_capacity(128);
  let mut vehicle_statement=None;
  for op in b["operations"].as_array().ok_or("operations")?{
   match op["kind"].as_str().ok_or("op kind")?{
    "stop_evidence"=>{
     let key=op["evidenceKey"].as_str().ok_or("key")?;let hash=op["evidenceChecksum"].as_str().ok_or("hash")?;
     let id=op["idempotencyKey"].as_str().ok_or("id")?;let captured=op["capturedAt"].as_str().ok_or("capture")?;
     if tx.execute(&accept,&[&key,&hash,&id,&captured])?>0{inserted+=1;pending.push(op);if pending.len()==128{evidence_writer::flush(tx,&pending)?;pending.clear();}}else{repeated+=1;}
    },
    "vehicle_state"=>{
     if vehicle_statement.is_none(){vehicle_statement=Some(tx.prepare(VEHICLE)?);}
     bind(tx,vehicle_statement.as_ref().unwrap(),op,&["stateKey","feedVersionId","sourceTripId","serviceDate","startTime","lineId","branchId","servicePatternId","vehicleId","entityId","latitude","longitude","bearing","speed","currentStopSequence","currentStopId","currentStationId","currentStatus","latestStopDelay","vehicleTimestamp","feedHeaderTimestamp","capturedAt","shapeId","projectionInput","projectionConfidence","contentChecksum","reportedPlatformCode"])?;vehicles+=1;
    },
    "service_alert"=>{
     let changed=bind(tx,ALERT,op,&["sourceAlertId","feedHeaderTimestamp","capturedAt","activePeriods","cause","effect","headerText","descriptionText","url","contentChecksum"])?;
     if changed>0{
      let id=op["sourceAlertId"].as_str().ok_or("alert id")?;tx.execute("DELETE FROM ingest.service_alert_target WHERE source_alert_id=$1",&[&id])?;
      for target in op["targets"].as_array().ok_or("targets")?{
       let mut t=target.clone();t["sourceAlertId"]=json!(id);
       bind(tx,TARGET,&t,&["sourceAlertId","order","feedVersionId","routeId","lineId","stopId","stationId","tripId"])?;
      }
     }alerts+=1;
    },
    "quarantine"=>{bind(tx,QUARANTINE,op,&["capturedAt","idempotencyKey","feedKind","feedHeaderTimestamp","entityId","tripId","routeId","stopId","reasonCode","diagnosticFields"])?;quarantine+=1;},
    _=>return Err("unsupported operation".into()),
   }
  }
  evidence_writer::flush(tx,&pending)?;
 }
 let mut p=poll.clone();p["evidenceChangedCount"]=json!(inserted);p["evidenceRepeatedCount"]=json!(repeated);
 p["persistenceDurationMs"]=json!(poll["persistenceDurationMs"].as_u64().unwrap_or(0).max(began.elapsed().as_millis() as u64));
 bind(tx,POLL,&p,&["capturedAt","idempotencyKey","feedKind","startedAt","completedAt","feedHeaderTimestamp","httpStatus","resultClass","responseBytes","entityTotal","matchedMadridCount","nonMadridCount","unmatchedCount","invalidCount","evidenceChangedCount","evidenceRepeatedCount","responseDurationMs","persistenceDurationMs","errorCode"])?;
 Ok(json!({"evidenceInserted":inserted,"evidenceRepeated":repeated,"vehiclesUpserted":vehicles,"alertsChanged":alerts,"quarantined":quarantine}))
}
pub const SNAPSHOTS:[(&str,&str);9]=[
 ("evidence","SELECT COALESCE(jsonb_agg(to_jsonb(e)-'id' ORDER BY captured_at,idempotency_key),'[]'::jsonb)::text FROM ingest.stop_evidence e"),
 ("state","SELECT COALESCE(jsonb_agg(to_jsonb(e) ORDER BY evidence_key),'[]'::jsonb)::text FROM ingest.evidence_state e"),
 ("polls","SELECT COALESCE(jsonb_agg(to_jsonb(e)-'id'-'persistence_duration_ms' ORDER BY captured_at,idempotency_key),'[]'::jsonb)::text FROM ingest.poll_run e"),
 ("vehicles","SELECT COALESCE(jsonb_agg(to_jsonb(e) ORDER BY state_key),'[]'::jsonb)::text FROM ingest.live_vehicle_state e"),
 ("vehicleBits","SELECT COALESCE(jsonb_agg(jsonb_build_array(state_key,encode(float8send(latitude),'hex'),encode(float8send(longitude),'hex'),encode(float4send(bearing),'hex'),encode(float4send(speed),'hex'),encode(float4send(projection_confidence),'hex')) ORDER BY state_key),'[]'::jsonb)::text FROM ingest.live_vehicle_state"),
 ("alerts","SELECT COALESCE(jsonb_agg(to_jsonb(e)-'updated_at' ORDER BY source_alert_id),'[]'::jsonb)::text FROM ingest.service_alert e"),
 ("targets","SELECT COALESCE(jsonb_agg(to_jsonb(e) ORDER BY source_alert_id,target_order),'[]'::jsonb)::text FROM ingest.service_alert_target e"),
 ("quarantine","SELECT COALESCE(jsonb_agg(to_jsonb(e)-'id' ORDER BY captured_at,idempotency_key),'[]'::jsonb)::text FROM ingest.quarantined_entity e"),
 ("payloads","SELECT COALESCE(jsonb_agg(to_jsonb(e)-'id' ORDER BY captured_at,idempotency_key),'[]'::jsonb)::text FROM ingest.filtered_payload e")
];
pub fn run(f:&Value)->Result<Value>{
 let mut client=evidence_writer::connect_local()?;let mut tx=client.transaction()?;
 let mut counts=Vec::new();
 for envelope in f["envelopes"].as_array().ok_or("envelopes")?{
  let mut nested=tx.transaction()?;
  match persist_batch(&mut nested,&envelope["poll"],envelope.get("batch")){
   Ok(r)=>{nested.commit()?;counts.push(json!({"ok":r}));},
   Err(e)=>{nested.rollback()?;if envelope["expectError"]==true{counts.push(json!({"error":true}));}else{return Err(e);}}
  }
 }
 let mut output=json!({"counts":counts});
 for (k,sql) in SNAPSHOTS{let rows=tx.query_one(sql,&[])?;output[k]=serde_json::from_str::<Value>(&rows.get::<_,String>(0))?;}
 tx.rollback()?;Ok(output)
}
