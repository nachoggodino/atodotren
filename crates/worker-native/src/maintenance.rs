//! Native maintenance runtime and integration-test runner. The scheduler uses Madrid civil time.
use crate::{analytics,canonicalize,closure,replay::Checkpoints,shutdown};
use postgres::Client;
use serde_json::{Value,json};
use chrono::{DateTime,Utc,Timelike};
use chrono_tz::Europe::Madrid;
type Result<T>=std::result::Result<T,Box<dyn std::error::Error>>;
fn minute(s:&str)->Result<u32>{
 let bytes=s.as_bytes();
 if bytes.len()!=5||bytes[2]!=b':'||!bytes.iter().enumerate().all(|(i,b)|i==2||b.is_ascii_digit()){return Err("invalid HH:MM".into())}
 let h:u32=s[..2].parse()?;let m:u32=s[3..].parse()?;
 if h>23||m>59{return Err("invalid HH:MM".into())}
 Ok(h*60+m)
}
struct Schedule{after:u32,before:u32,pilot:bool,last_date:Option<String>,last_hour:Option<String>}
struct Due{date:String,hour:String,finalize:bool,retain:bool}
impl Schedule{
 fn new(after:&str,before:&str,pilot:bool)->Result<Self>{
  let after=minute(after)?;let before=minute(before)?;
  if after>=before{return Err("invalid finalization window".into())}
  Ok(Self{after,before,pilot,last_date:None,last_hour:None})
 }
 fn due(&self,now:DateTime<Utc>)->Due{
  let local=now.with_timezone(&Madrid);let date=local.format("%Y-%m-%d").to_string();let hour=now.format("%Y-%m-%dT%H").to_string();
  let time=local.hour()*60+local.minute();
  Due{finalize:time>=self.after&&time<self.before&&self.last_date.as_ref()!=Some(&date),retain:self.pilot&&self.last_hour.as_ref()!=Some(&hour),date,hour}
 }
 fn complete(&mut self,due:&Due,finalized:bool,retained:bool){
  if due.finalize&&finalized{self.last_date=Some(due.date.clone());}
  if due.retain&&retained{self.last_hour=Some(due.hour.clone());}
 }
}
fn attempt(kind:&str,report:&mut Value,events:&mut Vec<Value>,operation:impl FnOnce()->Result<Value>)->bool{
 attempt_checked(kind,report,events,operation,|_|true)
}
fn attempt_checked(kind:&str,report:&mut Value,events:&mut Vec<Value>,operation:impl FnOnce()->Result<Value>,validate:impl FnOnce(&Value)->bool)->bool{
 let started=std::time::Instant::now();let result=operation();
 let ok=result.as_ref().is_ok_and(validate);
 if !ok{report["operationFailures"]=json!(report["operationFailures"].as_u64().unwrap()+1);}
 let mut counts=json!({});
 let mut event=json!({"kind":kind,"success":ok,"durationMs":started.elapsed().as_secs_f64()*1000.0});
 match &result{
  Ok(r)=>{
   for k in ["journeysCreated","journeysUpdated","journeysClosed","journeyStopsMaterialized","scopesAttempted","succeeded","noops","failed"]{if let Some(n)=r[k].as_u64(){counts[k]=json!(n);}}
   if kind=="finalize"{
    event["diagnostics"]=r["diagnostics"].clone();
    event["errorCount"]=json!(r["errors"].as_array().map_or(0,Vec::len));
   }
  },
  Err(e)=>{
   event["errorClass"]=json!("operation_error");
   if let Some(pg)=e.downcast_ref::<postgres::Error>(){
    event["errorClass"]=json!("postgres_error");
    if let Some(code)=pg.code(){event["sqlState"]=json!(code.code());}
   }
  }
 }
 event["counts"]=counts;
 events.push(event);ok
}
fn errors_empty(v:&Value)->bool{
 v.as_object().is_some_and(|o|o.is_empty())||v.as_array().is_some_and(|a|a.is_empty())
}
fn finalize_ok(v:&Value)->bool{
 errors_empty(&v["errors"])&&v["serviceDays"].as_array().is_some_and(|a|a.iter().all(|x|matches!(x["status"].as_str(),Some("verified"|"already_verified"))))
 &&v["months"].as_array().is_some_and(|a|a.iter().all(|x|matches!(x["status"].as_str(),Some("sealed"|"already_sealed"))))
}
fn parse(s:&Value)->Result<DateTime<Utc>>{Ok(DateTime::parse_from_rfc3339(s.as_str().ok_or("instant")?)?.with_timezone(&Utc))}
fn settings(f:&Value)->Result<Schedule>{Schedule::new(f["finalizeAfter"].as_str().unwrap_or("04:30"),f["finalizeBefore"].as_str().unwrap_or("06:30"),f["pilotRetention"]==true)}
pub fn run_schedule(f:&Value)->Result<Value>{
 let mut schedule=settings(f)?;let mut decisions=vec![];
 for cycle in f["cycles"].as_array().ok_or("cycles")?{
  let due=schedule.due(parse(&cycle["now"])?);
  decisions.push(json!({"finalize":due.finalize,"retain":due.retain}));
  schedule.complete(&due,cycle["finalizeSuccess"]==true,cycle["retentionSuccess"]==true);
 }
 Ok(json!(decisions))
}
fn cycle(pg:&mut Client,cache:&mut Checkpoints,clock:impl Fn()->DateTime<Utc>,schedule:&mut Schedule,report:&mut Value,events:&mut Vec<Value>,stop:&std::sync::atomic::AtomicBool){
 report["cyclesAttempted"]=json!(report["cyclesAttempted"].as_u64().unwrap()+1);
 attempt("canonicalize",report,events,||{
  let r=canonicalize::canonicalize_interruptible(pg,cache,&json!({"limit":100}),stop)?;
  if !errors_empty(&r["errors"]){return Err("canonicalize errors".into())}Ok(r)
 });
 if shutdown::requested(stop){return}
 attempt("close-journeys",report,events,||{
  let now=clock();let mut tx=pg.transaction()?;
  let r=closure::close_interruptible(&mut tx,&json!({"limit":100,"now":now.to_rfc3339()}),stop)?;
  if !errors_empty(&r["errors"]){return Err("closure errors".into())}
  tx.commit()?;Ok(r)
 });
 if shutdown::requested(stop){return}
 attempt("aggregate",report,events,||{
  let r=analytics::aggregate_interruptible(pg,&json!({"limit":20}),stop)?;
  if r["failed"]!=0{return Err("aggregate errors".into())}Ok(r)
 });
 // Same wall-clock sampling as TS: after the potentially long operations.
 if shutdown::requested(stop){return}
 let now=clock();let due=schedule.due(now);
 let finalized=if due.finalize{
  report["finalizationAttempts"]=json!(report["finalizationAttempts"].as_u64().unwrap()+1);
  attempt_checked("finalize",report,events,||{
   analytics::finalize_interruptible(pg,&json!({"limit":7,"now":now.to_rfc3339(),"retentionMode":"none"}),stop)
  },finalize_ok)
 }else{false};
 if shutdown::requested(stop){return}
 let retained=if due.retain{attempt("pilot-retention",report,events,||{
  analytics::pilot_retention(pg,&now.to_rfc3339())?;Ok(json!({}))
 })}else{false};
 schedule.complete(&due,finalized,retained);
}
// Only the guarded local audit runner accepts a reduced session timeout.
// This permits a real slow-statement regression without a 30s sleep in CI.
fn connect_fixture(timeout:Option<u64>)->Result<Client>{
 let mut pg=crate::evidence_writer::connect_local()?;
 if let Some(ms)=timeout{pg.query_one("SELECT set_config('statement_timeout',$1,false)",&[&ms.to_string()])?;}
 Ok(pg)
}
pub fn run(f:&Value)->Result<Value>{
 let mut schedule=settings(f)?;
 let timeout=if f["statementTimeoutMs"].is_null(){None}else{
  Some(f["statementTimeoutMs"].as_u64().filter(|ms|(1..=30000).contains(ms)).ok_or("invalid audit statement timeout")?)
 };
 let instants=f["instants"].as_array().ok_or("instants")?;
 if instants.is_empty()||instants.len()>1000{return Err("invalid cycle count".into())}
 let stop=shutdown::install()?;
 let mut pg=Some(connect_fixture(timeout)?);let mut cache=Checkpoints::default();
 let mut report=json!({"cyclesAttempted":0,"operationFailures":0,"finalizationAttempts":0,"stoppedBySignal":false});
 let mut events=vec![];
 for instant in instants{
  if shutdown::requested(&stop){break}
  if pg.as_ref().is_some_and(Client::is_closed){pg=None;}
  if pg.is_none(){pg=connect_fixture(timeout).ok();}
  if let Some(db)=pg.as_mut(){let now=parse(instant)?;cycle(db,&mut cache,||now,&mut schedule,&mut report,&mut events,&stop);}
  else{report["cyclesAttempted"]=json!(report["cyclesAttempted"].as_u64().unwrap()+1);report["operationFailures"]=json!(report["operationFailures"].as_u64().unwrap()+1);events.push(json!({"kind":"connect","success":false}));}
 }
 report["stoppedBySignal"]=json!(shutdown::requested(&stop));
 let mut result=json!({"report":report,"events":events});
 if timeout.is_some(){
  let client=pg.as_mut().ok_or("audit database connection lost")?;
  let row=client.query_one("SELECT setting::bigint FROM pg_settings WHERE name='statement_timeout'",&[])?;
  result["statementTimeoutMs"]=json!(row.get::<_,i64>(0));
 }
 Ok(result)
}
#[cfg(test)]
mod tests{
 use super::*;
 #[test]fn bounds(){assert!(Schedule::new("06:30","04:30",true).is_err());assert!(minute("24:00").is_err());assert!(minute("4:30").is_err());}
}

// Continuous service with explicit audit/production profile guards.
pub fn serve(once:bool,check_only:bool)->Result<Value>{
 let profile=crate::runtime_profile::Profile::from_env()?;
 let db=crate::db_connection::RuntimeDb::from_env("atodotren-maintenance-native")?;
 db.require_profile(profile)?;
 let interval=crate::db_connection::env_integer("MAINTENANCE_INTERVAL_MS",300000,1000,86400000)?;
 let after=std::env::var("MAINTENANCE_FINALIZE_AFTER").unwrap_or_else(|_|"04:30".into());
 let before=std::env::var("MAINTENANCE_FINALIZE_BEFORE").unwrap_or_else(|_|"06:30".into());
 let pilot=match std::env::var("MAINTENANCE_PILOT_RETENTION").as_deref(){Ok("true")=>true,Ok("false")|Err(_)=>false,_=>return Err("invalid MAINTENANCE_PILOT_RETENTION".into())};
 let mut schedule=Schedule::new(&after,&before,pilot)?;
 if check_only{return Ok(json!({"ok":true,"profile":profile.name(),"service":"maintenance","intervalMs":interval,"pilotRetention":pilot}))}
 let progress=crate::health::Progress::start("maintain")?;
 let stop=shutdown::install()?;
 let mut pg=None;let mut cache=Checkpoints::default();
 let mut report=json!({"cyclesAttempted":0,"operationFailures":0,"finalizationAttempts":0,"stoppedBySignal":false});
 while !shutdown::requested(&stop){
  let started=std::time::Instant::now();
  if pg.as_ref().is_some_and(Client::is_closed){pg=None;}
  if pg.is_none(){
   pg=match db.connect(){
    Ok(mut client)=>{
     // Transient network/query failure must not permanently stop the daemon.
     // A successfully queried incompatible schema remains a fatal startup error.
     match client.query_one("SELECT to_regclass('ingest.journey_evidence_version') IS NOT NULL",&[]){
      Ok(row)=>{if !row.get::<_,bool>(0){return Err("native maintenance requires versioned evidence schema".into())}Some(client)},
      Err(_)=>None
     }
    },
    Err(_)=>None
   };
  }
  let mut events=Vec::with_capacity(5);
  if let Some(client)=pg.as_mut(){
   cycle(client,&mut cache,Utc::now,&mut schedule,&mut report,&mut events,&stop);
  }else{
   report["cyclesAttempted"]=json!(report["cyclesAttempted"].as_u64().unwrap()+1);
   report["operationFailures"]=json!(report["operationFailures"].as_u64().unwrap()+1);
   events.push(json!({"kind":"connect","success":false}));
  }
  // Only successful core maintenance work counts as progress. A blocked
  // daily finalization is reported independently in the operation events.
  if !shutdown::requested(&stop)&&events.len()>=3&&events.iter().take(3).all(|e|e["success"]==true){if let Some(progress)=&progress{progress.mark();}}
  // Events are streamed, not accumulated over the lifetime of the daemon.
  eprintln!("{}",json!({"event":"maintenance.cycle","report":report,"operations":events}));
  if once{break}
  shutdown::wait(std::time::Duration::from_millis(interval).saturating_sub(started.elapsed()),&stop);
 }
 report["stoppedBySignal"]=json!(shutdown::requested(&stop));
 Ok(report)
}
