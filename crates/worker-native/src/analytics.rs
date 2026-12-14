//! Native orchestration of the existing database-owned aggregate and finalization
//! contracts. No independent implementation of historical metrics or drop policy.
use postgres::{Client,types::ToSql};
use serde_json::{Value,json};
use chrono::{NaiveDate,DateTime};
type Result<T>=std::result::Result<T,Box<dyn std::error::Error>>;
const DIRTY:&str=include_str!("sql/analytics-dirty.sql");
const DATES:&str=include_str!("sql/analytics-dates.sql");
const MONTHS:&str=include_str!("sql/analytics-months.sql");
pub const ALGORITHM:&str="aggregate-v1";
fn integer(opts:&Value,k:&str,default:i64,min:i64,max:i64)->Result<i64>{
 let n=if opts[k].is_null(){default}else{opts[k].as_i64().ok_or("integer required")?};
 if !(min..=max).contains(&n){return Err(format!("invalid {k}").into())}
 Ok(n)
}
fn algorithm(opts:&Value)->Result<&str>{
 let s=opts["algorithmVersion"].as_str().unwrap_or(ALGORITHM);
 if s.is_empty()||s.len()>40||!s.bytes().all(|c|c.is_ascii_lowercase()||c.is_ascii_digit()||b"_.-".contains(&c)){return Err("invalid algorithmVersion".into())}
 Ok(s)
}
fn day(opts:&Value,k:&str)->Result<Option<String>>{
 let Some(s)=opts[k].as_str()else{return Ok(None)};
 let parsed=NaiveDate::parse_from_str(s,"%Y-%m-%d")?;
 if parsed.to_string()!=s||(k=="month"&&!s.ends_with("-01")){return Err(format!("invalid {k}").into())}
 Ok(Some(s.to_owned()))
}
fn report(pg:&mut impl postgres::GenericClient,sql:&str,args:&[&(dyn ToSql+Sync)])->Result<Value>{
 Ok(serde_json::from_str(&pg.query_one(sql,args)?.get::<_,String>(0))?)
}
// The historical timetable materialization can take ~70s on production Neon.
// Keep the larger limit local to one transaction and below the 3m stop grace.
// PostgreSQL restores the session timeout on both commit and rollback.
const MATERIALIZATION_TIMEOUT_MS:u32=120_000;
fn materialize(pg:&mut Client,d:&str,algo:&str,now:&str,grace:i32)->Result<Value>{
 let mut tx=pg.transaction()?;
 tx.query_one("SELECT set_config('statement_timeout',$1,true)",&[&MATERIALIZATION_TIMEOUT_MS.to_string()])?;
 let result=report(&mut tx,"SELECT operations.materialize_expected_service_day($1::text::date,$2,$3::text::timestamptz,$4)::text",&[&d,&algo,&now,&grace]);
 match result{
  Ok(v)=>{tx.commit()?;Ok(v)},
  Err(e)=>{tx.rollback()?;Err(e)}
 }
}
fn selection(pg:&mut Client,explicit:Option<String>,sql:&str,args:&[&(dyn ToSql+Sync)])->Result<Vec<String>>{
 if let Some(d)=explicit{return Ok(vec![d])}
 Ok(pg.query(sql,args)?.into_iter().map(|r|r.get(0)).collect())
}
fn error_text(e:&(dyn std::error::Error+'static))->String{
 if let Some(pg)=e.downcast_ref::<postgres::Error>(){if let Some(db)=pg.as_db_error(){return db.message().to_owned()}}
 e.to_string()
}
pub fn aggregate(pg:&mut Client,opts:&Value)->Result<Value>{aggregate_interruptible(pg,opts,&std::sync::atomic::AtomicBool::new(false))}
pub fn aggregate_interruptible(pg:&mut Client,opts:&Value,stop:&std::sync::atomic::AtomicBool)->Result<Value>{
 let algo=algorithm(opts)?;let limit=integer(opts,"limit",20,1,500)?;
 let dates=selection(pg,day(opts,"serviceDate")?,DIRTY,&[&limit])?;
 let(mut results,mut errors)=(vec![],vec![]);let(mut succeeded,mut noops,mut attempted)=(0,0,0);
 for d in &dates{
  if crate::shutdown::requested(stop){break}attempted+=1;
  match report(pg,"SELECT analytics.recompute_daily($1::text::date,$2)::text",&[&d,&algo]){
   Ok(r)=>{match r["status"].as_str().unwrap_or("unknown"){
    "noop"=>noops+=1,"succeeded"=>succeeded+=1,s=>errors.push(format!("{d}: aggregation {s}"))
   };results.push(r);},
   Err(e)=>errors.push(format!("{d}: {}",error_text(e.as_ref())))
  }
 }
 Ok(json!({"command":"aggregate","algorithmVersion":algo,"scopesAttempted":attempted,"succeeded":succeeded,"noops":noops,"failed":errors.len(),"results":results,"errors":errors}))
}
// Diagnostic events contain only bounded structured fields, not database
// messages, SQL statements, connection strings or untrusted report details.
fn stage<T>(trace:&mut Vec<Value>,name:&str,scope:Option<&str>,op:impl FnOnce()->Result<T>)->Result<T>{
 let start=std::time::Instant::now();
 let result=op();
 let mut item=json!({"stage":name,"scope":scope,"success":result.is_ok(),"durationMs":start.elapsed().as_secs_f64()*1000.0});
 if let Err(ref err)=result{
  item["errorClass"]=json!("operation_error");
  if let Some(pg)=err.downcast_ref::<postgres::Error>(){
   item["errorClass"]=json!("postgres_error");
   if let Some(code)=pg.code(){item["sqlState"]=json!(code.code());}
   if pg.is_closed(){item["connectionClosed"]=json!(true);}
  }
 }
 trace.push(item);
 result
}
fn code(v:&Value)->Option<&str>{
 v.as_str().filter(|s|!s.is_empty()&&s.len()<=96&&s.bytes().all(|c|c.is_ascii_lowercase()||c.is_ascii_digit()||b"_-".contains(&c)))
}
fn trace_report(trace:&mut [Value],v:&Value){
 if let Some(item)=trace.last_mut(){
  if let Some(status)=code(&v["status"]){item["status"]=json!(status);}
  if let Some(blockers)=v["blockers"].as_array(){
   item["blockers"]=json!(blockers.iter().take(32).filter_map(code).collect::<Vec<_>>());
  }
  for k in ["expectedJourneys","expectedStops","expectedJourneyCount","expectedStopCount","canonicalJourneyCount","canonicalStopCount","journeysCreated","stopsCreated"]{
   if let Some(n)=v[k].as_u64(){item[k]=json!(n);}
  }
 }
}
fn stage_report(trace:&mut Vec<Value>,name:&str,scope:&str,op:impl FnOnce()->Result<Value>)->Result<Value>{
 let result=stage(trace,name,Some(scope),op)?;
 trace_report(trace,&result);
 Ok(result)
}
pub fn finalize(pg:&mut Client,opts:&Value)->Result<Value>{finalize_interruptible(pg,opts,&std::sync::atomic::AtomicBool::new(false))}
pub fn finalize_interruptible(pg:&mut Client,opts:&Value,stop:&std::sync::atomic::AtomicBool)->Result<Value>{
 let algo=algorithm(opts)?;let limit=integer(opts,"limit",20,1,200)?;
 let grace=integer(opts,"graceSeconds",7200,0,86400)? as i32;
 let month_grace=integer(opts,"monthGraceHours",48,0,168)? as i32;
 let now=opts["now"].as_str().ok_or("now")?;DateTime::parse_from_rfc3339(now)?;
 // Automatic maintenance is strictly non-destructive. Administrative
 // authorizations, manual acknowledgements and apply remain in TS for now.
 if opts["retentionMode"].as_str().unwrap_or("none")!="none"||!opts["acknowledgeIncomplete"].is_null(){return Err("manual finalization/retention modes not supported".into())}
 let explicit_day=day(opts,"serviceDate")?;
 let explicit_month=day(opts,"month")?;
 let(mut days,mut months,mut summaries,mut errors,mut trace)=(vec![],vec![],vec![],vec![],vec![]);
 let dates=stage(&mut trace,"select-service-days",None,||selection(pg,explicit_day,DATES,&[&algo,&now,&limit]));
 let selected=dates.is_ok();
 match dates{
  Ok(dates)=>for d in dates{
   if crate::shutdown::requested(stop){break}
   let outcome=(||->Result<Value>{
    let materialized=stage_report(&mut trace,"materialize-expected-service-day",&d,||materialize(pg,&d,algo,now,grace));
    if let Some(item)=trace.last_mut(){item["statementTimeoutMs"]=json!(MATERIALIZATION_TIMEOUT_MS);}
    materialized?;
    if crate::shutdown::requested(stop){return Err("finalization interrupted".into())}
    stage_report(&mut trace,"recompute-daily",&d,||report(pg,"SELECT analytics.recompute_daily($1::text::date,$2)::text",&[&d,&algo]))?;
    if crate::shutdown::requested(stop){return Err("finalization interrupted".into())}
    summaries.push(stage_report(&mut trace,"summarize-operations-date",&d,||report(pg,"SELECT operations.summarize_operations_date($1::text::date)::text",&[&d]))?);
    if crate::shutdown::requested(stop){return Err("finalization interrupted".into())}
    stage_report(&mut trace,"finalize-service-day",&d,||report(pg,"SELECT operations.finalize_service_day($1::text::date,$2,$3::text::timestamptz,$4)::text",&[&d,&algo,&now,&grace]))
   })();
   match outcome{Ok(r)=>{
    let status=r["status"].as_str().unwrap_or("unknown");
    if ["failed","blocked","locked"].contains(&status){errors.push(format!("{d}: finalization {status}"));}
    days.push(r);
   },Err(e)=>errors.push(format!("{d}: {}",error_text(e.as_ref())))}
  },
  Err(e)=>errors.push(format!("select-service-days: {}",error_text(e.as_ref())))
 }
 if selected&&!crate::shutdown::requested(stop){
  match stage(&mut trace,"select-months",None,||selection(pg,explicit_month,MONTHS,&[&algo,&now,&limit])){
   Ok(month_candidates)=>for d in month_candidates{
    if crate::shutdown::requested(stop){break}
    match stage_report(&mut trace,"seal-month",&d,||report(pg,"SELECT operations.seal_month($1::text::date,$2,$3::text::timestamptz,$4)::text",&[&d,&algo,&now,&month_grace])){
     Ok(r)=>{let status=r["status"].as_str().unwrap_or("unknown");
      if ["failed","blocked","locked"].contains(&status){errors.push(format!("{d}: month sealing {status}"));}
      months.push(r);
     },Err(e)=>errors.push(format!("{d}: {}",error_text(e.as_ref())))
    }
   },
   Err(e)=>errors.push(format!("select-months: {}",error_text(e.as_ref())))
  }
 }
 Ok(json!({"command":"finalize","algorithmVersion":algo,"checkedAt":now,"serviceDays":days,"months":months,"operationsSummaries":summaries,"retention":{"mode":"none","candidates":[],"authorizations":[],"drops":[],"liveState":null},"errors":errors,"diagnostics":trace}))
}
#[cfg(test)]
mod diagnostics_tests{
 use super::*;
 #[test]fn diagnostic_report_is_bounded_and_structured(){
  let mut trace=vec![json!({"stage":"finalize-service-day"})];
  let blockers=vec!["expected_stop_count_mismatch";40];
  trace_report(&mut trace,&json!({"status":"blocked","blockers":blockers,"details":{"secret":"do-not-log"},"canonicalStopCount":13}));
  assert_eq!(trace[0]["status"],"blocked");assert_eq!(trace[0]["canonicalStopCount"],13);
  assert_eq!(trace[0]["blockers"].as_array().unwrap().len(),32);
  assert!(trace[0].get("details").is_none());
  trace_report(&mut trace,&json!({"status":"invalid status secret","blockers":["good_code","secret text"]}));
  assert_eq!(trace[0]["blockers"],json!(["good_code"]));
 }
 #[test]fn stage_errors_do_not_log_raw_messages(){
  let mut trace=vec![];
  let result:Result<()>=stage(&mut trace,"select-service-days",None,||Err("secret fixture".into()));
  assert!(result.is_err());assert_eq!(trace[0]["success"],false);
  assert!(!trace[0].to_string().contains("secret fixture"));
 }
}
pub fn pilot_retention(pg:&mut Client,now:&str)->Result<Value>{
 DateTime::parse_from_rfc3339(now)?;
 report(pg,"SELECT operations.prune_pilot_ingest($1::text::timestamptz,$2)::text",&[&now,&ALGORITHM])
}
pub fn run(f:&Value)->Result<Value>{
 let mut pg=crate::evidence_writer::connect_local()?;
 let mut reports=vec![];
 for op in f["operations"].as_array().ok_or("operations")?{
  reports.push(match op["kind"].as_str(){
   Some("aggregate")=>aggregate(&mut pg,op)?,
   Some("finalize")=>finalize(&mut pg,op)?,
   Some("pilot-retention")=>pilot_retention(&mut pg,op["now"].as_str().ok_or("now")?)?,
   _=>return Err("unknown analytics operation".into())
  });
 }
 Ok(json!({"reports":reports}))
}
