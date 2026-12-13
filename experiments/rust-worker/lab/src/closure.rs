//! Native journey closure; requires migration 0037.
use postgres::GenericClient;
use serde_json::{Value,json};
type Result<T>=std::result::Result<T,Box<dyn std::error::Error>>;
const ELIGIBLE:&str=include_str!("sql/close-eligible.sql");
const STOPS:&str=include_str!("sql/close-stops.sql");
const JOURNEY:&str=include_str!("sql/close-journey.sql");
pub fn close(tx:&mut impl GenericClient,opts:&Value)->Result<Value>{
 close_interruptible(tx,opts,&std::sync::atomic::AtomicBool::new(false))
}
pub fn close_interruptible(tx:&mut impl GenericClient,opts:&Value,stop:&std::sync::atomic::AtomicBool)->Result<Value>{
 let grace:i32=opts["graceSeconds"].as_i64().unwrap_or(7200).try_into()?;
 let limit:i64=opts["limit"].as_i64().unwrap_or(100);
 if !(0..=86400).contains(&grace)||limit<1{return Err("invalid closure bounds".into())}
 let now=opts["now"].as_str().ok_or("now")?;
 let day=opts["serviceDate"].as_str();
 let mut statuses=json!({"pending":0,"reported_only":0,"observed_presence":0,"skipped":0,"canceled":0,"missing_evidence":0});
 let eligible=tx.query(ELIGIBLE,&[&grace,&now,&day,&limit])?;
 if eligible.is_empty(){return Ok(json!({"journeysClosed":0,"statuses":statuses,"errors":{}}))}
 let stop_stmt=tx.prepare(STOPS)?;
 let journey_stmt=tx.prepare(JOURNEY)?;
 let mut closed=0;
 for j in eligible{
  if crate::shutdown::requested(stop){break}
  let day:String=j.get(0);let id:String=j.get(1);
  for s in tx.query(&stop_stmt,&[&day,&id,&now])?{
   let status:String=s.get(0);
   statuses[&status]=json!(statuses[&status].as_u64().ok_or("unknown status")?+1);
  }
  tx.execute(&journey_stmt,&[&day,&id,&now])?;closed+=1;
 }
 Ok(json!({"journeysClosed":closed,"statuses":statuses,"errors":{}}))
}
pub fn run(f:&Value)->Result<Value>{
 let mut pg=crate::evidence_writer::connect_local()?;let mut tx=pg.transaction()?;
 let mut reports=vec![];
 for opts in f["options"].as_array().ok_or("options")?{reports.push(close(&mut tx,opts)?);}
 let mut out=json!({"reports":reports});
 for (k,sql) in [
  ("journeys","SELECT COALESCE(jsonb_agg(to_jsonb(j)-'updated_at' ORDER BY service_date,id),'[]'::jsonb)::text FROM core.journey j"),
  ("stops","SELECT COALESCE(jsonb_agg(to_jsonb(s)-'updated_at' ORDER BY service_date,journey_id,stop_sequence),'[]'::jsonb)::text FROM core.journey_stop s")
 ]{out[k]=serde_json::from_str::<Value>(&tx.query_one(sql,&[])?.get::<_,String>(0))?;}
 tx.rollback()?;Ok(out)
}
