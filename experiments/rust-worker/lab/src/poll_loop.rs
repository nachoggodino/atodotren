//! Experimental finite HTTP polling loop. The entrypoint intentionally
//! restricts both PostgreSQL and HTTP to local test fixtures.
use crate::{acquire,decoder,evidence_writer,normalizer::{normalize_one,checksum},persist::persist_batch,spool::Spool,static_index::StaticCache,worker_core::identities,committed_replay,shutdown};
use chrono::{DateTime,Utc,SecondsFormat};
use postgres::Client;
use serde_json::{Value,json};
use std::{path::Path,time::{Duration,Instant}};
type Result<T>=std::result::Result<T,Box<dyn std::error::Error>>;
const HEALTH:&str="UPDATE operations.ingest_health SET
 last_durable_cycle_at=COALESCE($1::text::timestamptz,last_durable_cycle_at),
 last_postgres_cycle_at=COALESCE($2::text::timestamptz,last_postgres_cycle_at),
 last_heartbeat_at=COALESCE($8::text::timestamptz,last_heartbeat_at),
 consecutive_failures=$3::text::integer,last_failure_code=$4,
 spool_pending_count=$5::text::bigint,spool_bytes=$6::text::bigint,
 spool_dropped_count=$7::text::bigint,updated_at=clock_timestamp() WHERE singleton";
fn now()->String{Utc::now().to_rfc3339_opts(SecondsFormat::Millis,true)}
fn inc(v:&mut Value,k:&str,n:u64){v[k]=json!(v[k].as_u64().unwrap_or(0)+n)}
fn ensure(pg:&mut Option<Client>,connect:&impl Fn()->Result<Client>){
 if pg.as_ref().is_some_and(Client::is_closed){*pg=None;}
 if pg.is_none(){*pg=connect().ok();}
}
fn persist(pg:&mut Option<Client>,spool:&mut Spool,poll:&Value,batch:Option<&Value>,connect:&impl Fn()->Result<Client>)->Result<(bool,bool,u64,u64)>{
 // Never let a fresh capture overtake an older unacknowledged envelope.
 if spool.stats()?.pending_count==0 {
 ensure(pg,connect);
 if let Some(client)=pg.as_mut(){
  let attempt=(||->Result<Value>{let mut tx=client.transaction()?;let result=persist_batch(&mut tx,poll,batch)?;tx.commit()?;Ok(result)})();
  if let Ok(result)=attempt{return Ok((true,true,result["evidenceInserted"].as_u64().unwrap_or(0),result["evidenceRepeated"].as_u64().unwrap_or(0)))}
  *pg=None;
 }
 }
 let mut envelope=json!({"poll":poll});if let Some(batch)=batch{envelope["batch"]=batch.clone();}
 let queued=spool.enqueue(envelope)?;
 Ok((queued.stored,false,0,0))
}
fn fail(p:&mut Value,code:&str,error:&str){
 p["resultClass"]=json!(code);p["errorCode"]=json!(error);
}
fn bound(v:&Value,key:&str,max:u64)->Result<u64>{
 let n=v[key].as_u64().ok_or("missing numeric setting")?;
 if n==0||n>max{return Err(format!("invalid {key}").into())}
 Ok(n)
}
pub fn run(f:&Value,path:&Path)->Result<Value>{run_mode(f,path,Some(bound(f,"cycles",1000)?),evidence_writer::connect_local,false)}
fn run_mode(f:&Value,path:&Path,cycles:Option<u64>,connect:impl Fn()->Result<Client>,service:bool)->Result<Value>{
 let interval=bound(f,"cycleIntervalMs",3_600_000)?;
 let alert_interval=bound(f,"alertIntervalMs",3_600_000)?;
 let timeout=bound(f,"requestTimeoutMs",60_000)?;
 let maximum=bound(f,"maxResponseBytes",256*1024*1024)? as usize;
 let endpoints=f["endpoints"].as_array().ok_or("endpoints")?;
 for e in endpoints{
  let u=reqwest::Url::parse(e["url"].as_str().ok_or("url")?)?;
  if u.scheme()!="http"||u.host_str()!=Some("127.0.0.1"){return Err("only loopback HTTP permitted".into())}
  if !["trip_updates","vehicle_positions","service_alerts"].contains(&e["kind"].as_str().unwrap_or("")){return Err("unknown feed kind".into())}
 }
 // Fail closed on a malformed or non-local DB configuration. Reconnects
 // during the run use the same validated local connection contract.
 let mut pg=if service{None}else{Some(connect()?)};
 let mut cache=StaticCache::default();
 let mut spool=Spool::open(path,f["spoolMaxBytes"].as_u64().unwrap_or(64*1024*1024),f["spoolMaxBacklogMs"].as_i64().unwrap_or(48*3600*1000))?;
 let http=acquire::client(Duration::from_millis(timeout))?;
 let heartbeat=f["heartbeatUrl"].as_str();
 if let Some(url)=heartbeat{let u=reqwest::Url::parse(url)?;if u.scheme()!="http"||u.host_str()!=Some("127.0.0.1"){return Err("only loopback heartbeat permitted".into())}}
 let heartbeat_client=if heartbeat.is_some(){Some(acquire::client(Duration::from_secs(10))?)}else{None};
 let(mut heartbeat_delivered,mut heartbeat_failed)=(0u64,0u64);
 let stop=shutdown::install()?;
 let mut report=json!({"cyclesAttempted":0,"successfulCycles":0,"postgresPersistedFeeds":0,"spooledFeeds":0,"replayedFeeds":0,"evidenceInserted":0,"evidenceRepeated":0,"matchedMadrid":0,"nonMadrid":0,"unmatched":0,"invalid":0,"responseBytes":0,"stoppedBySignal":false});
 let mut last_alert:Option<Instant>=None;
 let mut failures=0u64;
 for cycle in 0u64..{
  if cycles.is_some_and(|n|cycle>=n){break}
  if shutdown::requested(&stop){break}
  let cycle_start=Instant::now();let mut successful=true;let mut polls=0;
  inc(&mut report,"cyclesAttempted",1);
  ensure(&mut pg,&connect);
  if let Some(db)=pg.as_mut(){match committed_replay::drain_interruptible(db,&mut spool,false,&stop){Ok(n)=>inc(&mut report,"replayedFeeds",n),Err(_)=>pg=None}}
  for e in endpoints{
   if shutdown::requested(&stop){successful=false;break}
   if e["enabled"]==false{continue}
   let kind=e["kind"].as_str().unwrap();
   if kind=="service_alerts"{
    if last_alert.is_some_and(|t|cycle_start.saturating_duration_since(t)<Duration::from_millis(alert_interval)){continue}
    last_alert=Some(cycle_start);
   }
   polls+=1;
   let started=now();
   let mut poll=json!({"feedKind":kind,"startedAt":started,"resultClass":"success","responseBytes":0,"entityTotal":0,"matchedMadridCount":0,"nonMadridCount":0,"unmatchedCount":0,"invalidCount":0,"responseDurationMs":0,"persistenceDurationMs":0});
   let mut batch=None;
   // Fixed short delay is deliberately fixture-only. Production jitter and
   // signal-driven cancellation belong to the production runtime.
   match acquire::fetch(&http,e["url"].as_str().unwrap(),maximum,&stop,||Duration::from_millis(5)){
    Err(err)=>{
     fail(&mut poll,err.code,err.code);poll["responseDurationMs"]=json!(err.duration_ms);
     if let Some(s)=err.status{poll["httpStatus"]=json!(s);}
    },
    Ok(acquired)=>{
     poll["httpStatus"]=json!(acquired.status);poll["responseBytes"]=json!(acquired.body.len());poll["responseDurationMs"]=json!(acquired.duration_ms);
     inc(&mut report,"responseBytes",acquired.body.len() as u64);
     let captured=now();
     poll["capturedAt"]=json!(captured);
     match decoder::decode(&acquired.body,kind){
      Err(code)=>fail(&mut poll,code,code),
      Ok(feed)=>{
       let request=identities(&feed,&captured)?;
       let at=DateTime::parse_from_rfc3339(&captured)?.timestamp_millis();
       ensure(&mut pg,&connect);
       let index=match pg.as_mut(){Some(db)=>cache.load(db,&request,at,false,false),None=>cache.offline(&request)};
       match index{
        Err(_)=>fail(&mut poll,"persistence_error","static.index_unavailable"),
        Ok((index,_))=>{
         let normalized=normalize_one(&feed,&captured,&index)?;
         poll["feedHeaderTimestamp"]=feed["headerTimestamp"].clone();poll["entityTotal"]=feed["entityTotal"].clone();
         for k in ["matchedMadrid","nonMadrid","unmatched","invalid"]{
          let field=format!("{k}Count");poll[&field]=normalized[&field].clone();inc(&mut report,k,normalized[&field].as_u64().unwrap_or(0));
         }
         batch=Some(normalized);
        }
       }
      }
     }
    }
   }
   let completed=now();poll["completedAt"]=json!(completed);
   if poll["resultClass"]!="success"{successful=false;poll["capturedAt"]=json!(completed);}
   poll["idempotencyKey"]=json!(checksum(&poll));
   let(durable,postgres,inserted,repeated)=persist(&mut pg,&mut spool,&poll,batch.as_ref(),&connect)?;
   if postgres{inc(&mut report,"postgresPersistedFeeds",1)}else if durable{inc(&mut report,"spooledFeeds",1)}
   if !durable{successful=false}
   inc(&mut report,"evidenceInserted",inserted);inc(&mut report,"evidenceRepeated",repeated);
  }
  if successful&&polls>0{inc(&mut report,"successfulCycles",1);failures=0;}else{failures+=1;}
  let heartbeat_at=if successful&&polls>0&&!shutdown::requested(&stop){
   if let (Some(url),Some(client))=(heartbeat,heartbeat_client.as_ref()){
    match client.get(url).send(){Ok(response) if response.status().is_success()=>{heartbeat_delivered+=1;Some(now())},_=>{heartbeat_failed+=1;None}}
   }else{None}
  }else{None};
  let stats=spool.stats()?;
  if let Some(db)=pg.as_mut(){
   let durable=successful.then(now);let postgres=if stats.pending_count==0{durable.clone()}else{None};
   let code=(!successful).then_some("cycle.failed");
   let args=[failures.to_string(),stats.pending_count.to_string(),stats.size_bytes.to_string(),stats.dropped_count.to_string()];
   if db.execute(HEALTH,&[&durable,&postgres,&args[0],&code,&args[1],&args[2],&args[3],&heartbeat_at]).is_err(){pg=None;}
  }
  if service{eprintln!("{}",json!({"event":"ingest.cycle","report":report,"spoolPending":stats.pending_count,"heartbeatDelivered":heartbeat_delivered,"heartbeatFailed":heartbeat_failed}));}
  if cycles.is_none_or(|n|cycle+1<n){shutdown::wait(Duration::from_millis(interval).saturating_sub(cycle_start.elapsed()),&stop);}
 }
 report["stoppedBySignal"]=json!(shutdown::requested(&stop));
 let stats=spool.stats()?;
 Ok(json!({"report":report,"spoolPending":stats.pending_count,"spoolDropped":stats.dropped_count,"heartbeatDelivered":heartbeat_delivered,"heartbeatFailed":heartbeat_failed}))
}

fn env_bool(key:&str,default:bool)->Result<bool>{
 match std::env::var(key).as_deref(){Ok("true")=>Ok(true),Ok("false")=>Ok(false),Ok("")|Err(_)=>Ok(default),_=>Err(format!("invalid {key}").into())}
}
pub fn serve(once:bool)->Result<Value>{
 use crate::db_connection::{RuntimeDb,env_integer};
 if std::env::var("ATODOTREN_NATIVE_EXPERIMENT").as_deref()!=Ok("true"){return Err("ATODOTREN_NATIVE_EXPERIMENT=true required".into())}
 let db=RuntimeDb::from_env("atodotren-worker-native")?;
 db.require_audit_target()?;
 let mut endpoints=vec![];
 for (kind,key) in [("trip_updates","GTFS_RT_TRIP_UPDATES"),("vehicle_positions","GTFS_RT_VEHICLE_POSITIONS"),("service_alerts","GTFS_RT_SERVICE_ALERTS")]{
  let enabled=env_bool(&format!("{key}_ENABLED"),true)?;
  if !enabled{continue}
  let url=std::env::var(format!("{key}_URL")).map_err(|_|format!("{key}_URL required in audit mode"))?;
  endpoints.push(json!({"kind":kind,"enabled":true,"url":url}));
 }
 if endpoints.is_empty(){return Err("no enabled feed".into())}
 // Do not silently discard configured operational transports.
 for key in ["SMTP_HOST","TELEGRAM_BOT_TOKEN","TELEGRAM_CHAT_ID"]{
  if std::env::var(key).is_ok_and(|v|!v.trim().is_empty()){return Err(format!("{key} not yet supported by native candidate").into())}
 }
 let path=std::env::var("SQLITE_SPOOL_PATH").map_err(|_|"SQLITE_SPOOL_PATH required in audit mode")?;
 if path.trim().is_empty(){return Err("empty SQLITE_SPOOL_PATH".into())}
 let config=json!({
  "endpoints":endpoints,
  "cycleIntervalMs":env_integer("GTFS_RT_CYCLE_INTERVAL_MS",30000,1,3600000)?,
  "alertIntervalMs":env_integer("GTFS_RT_ALERT_INTERVAL_MS",60000,1,3600000)?,
  "requestTimeoutMs":env_integer("GTFS_RT_REQUEST_TIMEOUT_MS",10000,1,60000)?,
  "maxResponseBytes":env_integer("GTFS_RT_MAX_RESPONSE_BYTES",33554432,1,268435456)?,
  "spoolMaxBytes":env_integer("SQLITE_SPOOL_MAX_BYTES",1073741824,1,10737418240)?,
  "spoolMaxBacklogMs":env_integer("SQLITE_SPOOL_MAX_BACKLOG_MS",172800000,1,172800000)?,
  "heartbeatUrl":std::env::var("HEARTBEAT_URL").ok().filter(|s|!s.trim().is_empty())
 });
 let cycles=if once{Some(1)}else if std::env::var_os("ATODOTREN_AUDIT_CYCLES").is_some(){Some(env_integer("ATODOTREN_AUDIT_CYCLES",60,1,1000)?)}else{None};
 run_mode(&config,Path::new(&path),cycles,||db.connect(),true)
}
