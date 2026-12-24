//! Production HTTP polling loop and isolated finite audit entry point.
use crate::{acquire,decoder,evidence_writer,normalizer::{normalize_one,checksum},persist::persist_batch,spool::Spool,static_index::StaticCache,worker_core::identities,committed_replay,shutdown,incidents::Tracker};
use chrono::{DateTime,Utc,SecondsFormat};
use crate::runtime_profile::Profile;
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
#[derive(Default)]
struct FeedQuality {
    // Last non-empty Madrid prediction batch. An overnight gap is not a schema change.
    fields: Option<(bool, bool)>,
}

impl FeedQuality {
    fn observe(&mut self, batch: &Value) -> Option<Value> {
        let mut rejected = 0;
        for op in batch["operations"].as_array()? {
            if op["reasonCode"].as_str().is_some_and(|code| code.starts_with("quality.")) {
                rejected += 1;
            }
        }
        let mut change = false;
        let mut initial = false;
        let (mut times, mut delays, mut updates) = (0, 0, 0);
        if batch["feedKind"] == "trip_updates" {
            for entity in batch["filteredEntities"].as_array()? {
                if entity["trip"]["scheduleRelationship"] == "CANCELED" { continue; }
                for update in entity["stopUpdates"].as_array().into_iter().flatten() {
                    if update["relationship"] != "SCHEDULED" { continue; }
                    updates += 1;
                    if update["arrivalTime"].is_number() { times += 1; }
                    if update["arrivalDelay"].is_number() { delays += 1; }
                }
            }
            if updates > 0 {
                let current = (times > 0, delays > 0);
                initial = self.fields.is_none();
                change = self.fields.is_some_and(|old| old != current);
                self.fields = Some(current);
            }
        }
        (initial || change || rejected > 0).then(|| json!({
            "event": "ingest.evidence_quality", "feedKind": batch["feedKind"],
            "capturedAt": batch["capturedAt"], "quarantined": rejected,
            "scheduledUpdates": updates, "withArrivalTime": times, "withArrivalDelay": delays,
            "initial": initial, "fieldsChanged": change
        }))
    }
}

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
pub fn run(f:&Value,path:&Path)->Result<Value>{run_mode(f,path,Some(bound(f,"cycles",1000)?),evidence_writer::connect_local,false,None,Profile::Audit,None)}
fn run_mode(f:&Value,path:&Path,cycles:Option<u64>,connect:impl Fn()->Result<Client>,service:bool,smtp:Option<&crate::smtp::Smtp>,profile:Profile,archive_options:Option<crate::archive_spool::Options>)->Result<Value>{
 let interval=bound(f,"cycleIntervalMs",3_600_000)?;
 let alert_interval=bound(f,"alertIntervalMs",3_600_000)?;
 let timeout=bound(f,"requestTimeoutMs",60_000)?;
 let maximum=bound(f,"maxResponseBytes",256*1024*1024)? as usize;
 // Only the isolated finite audit command may use deterministic capture
 // instants. Production service configuration cannot enable this path.
 let fixture_start=match f["fixtureClockStart"].as_str(){
  Some(s) if !service&&!profile.production()&&!cfg!(feature="production-candidate")=>Some(DateTime::parse_from_rfc3339(s)?.with_timezone(&Utc)),
  Some(_)=>return Err("fixture clock is restricted to local audit".into()),
  None if f["fixtureClockStart"].is_null()=>None,
  None=>return Err("invalid fixture clock".into()),
 };
 let endpoints=f["endpoints"].as_array().ok_or("endpoints")?;
 for e in endpoints{
  let u=reqwest::Url::parse(e["url"].as_str().ok_or("url")?)?;
  if !profile.feed(&u){return Err("feed endpoint outside allowed profile".into())}
  if !["trip_updates","vehicle_positions","service_alerts"].contains(&e["kind"].as_str().unwrap_or("")){return Err("unknown feed kind".into())}
 }
 // Fail closed on a malformed or non-local DB configuration. Reconnects
 // during the run use the same validated local connection contract.
 let progress=if service{crate::health::Progress::start("ingest")?}else{None};
 let mut pg=if service{None}else{Some(connect()?)};
 let mut cache=StaticCache::default();
 let spool_capacity=f["spoolMaxBytes"].as_u64().unwrap_or(64*1024*1024);
 let mut spool=Spool::open(path,spool_capacity,f["spoolMaxBacklogMs"].as_i64().unwrap_or(48*3600*1000))?;
 let http=acquire::profile_client(Duration::from_millis(timeout),profile,false)?;
 let heartbeat=f["heartbeatUrl"].as_str();
 if let Some(url)=heartbeat{let u=reqwest::Url::parse(url)?;if !profile.heartbeat(&u){return Err("heartbeat outside allowed profile".into())}}
 let heartbeat_client=if heartbeat.is_some(){Some(acquire::profile_client(Duration::from_secs(10),profile,true)?)}else{None};
 let(mut heartbeat_delivered,mut heartbeat_failed)=(0u64,0u64);
 let stop=shutdown::install()?;
 let intervals:serde_json::Map<String,Value>=endpoints.iter().filter(|e|e["enabled"]!=false).map(|e|{
  let k=e["kind"].as_str().unwrap();(k.to_owned(),json!(if k=="service_alerts"{alert_interval}else{interval}))
 }).collect();
 let mut archive=archive_options.map(|o|crate::archive_producer::Producer::start(o,Value::Object(intervals))).transpose()?;
 let mut report=json!({"cyclesAttempted":0,"successfulCycles":0,"postgresPersistedFeeds":0,"spooledFeeds":0,"replayedFeeds":0,"evidenceInserted":0,"evidenceRepeated":0,"matchedMadrid":0,"nonMadrid":0,"unmatched":0,"invalid":0,"responseBytes":0,"stoppedBySignal":false});
 let mut last_alert:Option<Instant>=None;
 let mut last_fixture_alert:Option<u64>=None;
 let mut failures=0u64;
 let mut incidents=Tracker::default();
 let mut last_success=Instant::now();let mut last_heartbeat=last_success;
 let mut previous_dropped=spool.stats()?.dropped_count;
 let threshold=f["failureThreshold"].as_u64().unwrap_or(3);
 let recovery_threshold=f["matchingRecoveryThreshold"].as_u64().unwrap_or(3);
 let minimum=f["matchingRateMinimum"].as_f64().unwrap_or(0.02);
 let recovery_minimum=f["matchingRateRecoveryMinimum"].as_f64().unwrap_or(0.05);
 let malformed_maximum=f["malformedRateMaximum"].as_f64().unwrap_or(0.25);
 let spool_warning=f["spoolWarningRatio"].as_f64().unwrap_or(0.75);
 let stale=Duration::from_millis(f["staleAfterMs"].as_u64().unwrap_or(120000));
 if !(1..=100).contains(&threshold)||!(1..=100).contains(&recovery_threshold)||minimum>=recovery_minimum||[minimum,recovery_minimum,malformed_maximum,spool_warning].iter().any(|r|!(0.0..=1.0).contains(r)){return Err("invalid incident configuration".into())}
 let mut quality = FeedQuality::default();
 for cycle in 0u64..{
  if cycles.is_some_and(|n|cycle>=n){break}
  if shutdown::requested(&stop){break}
  let cycle_start=Instant::now();let mut successful=true;let mut polls=0;
  let mut quality_events = Vec::new();
  let capture_clock=||fixture_start.as_ref().map_or_else(now,|t|
   (*t+chrono::Duration::milliseconds((cycle*interval) as i64)).to_rfc3339_opts(SecondsFormat::Millis,true));
  let(mut matched,mut matchable,mut invalid,mut entities)=(0u64,0u64,0u64,0u64);let mut static_mismatch=false;
  inc(&mut report,"cyclesAttempted",1);
  ensure(&mut pg,&connect);
  let mut replay_failed=pg.is_none()&&spool.stats()?.pending_count>0;
  if let Some(db)=pg.as_mut(){match committed_replay::drain_interruptible(db,&mut spool,false,&stop){Ok(n)=>inc(&mut report,"replayedFeeds",n),Err(_)=>{replay_failed=true;pg=None;}}}
  for e in endpoints{
   if shutdown::requested(&stop){successful=false;break}
   if e["enabled"]==false{continue}
   let kind=e["kind"].as_str().unwrap();
   if kind=="service_alerts"{
    if fixture_start.is_some(){
     if last_fixture_alert.is_some_and(|c|cycle.saturating_sub(c).saturating_mul(interval)<alert_interval){continue}
     last_fixture_alert=Some(cycle);
    }else{
     if last_alert.is_some_and(|t|cycle_start.saturating_duration_since(t)<Duration::from_millis(alert_interval)){continue}
     last_alert=Some(cycle_start);
    }
   }
   polls+=1;
   let started=capture_clock();
   let mut poll=json!({"feedKind":kind,"startedAt":started,"resultClass":"success","responseBytes":0,"entityTotal":0,"matchedMadridCount":0,"nonMadridCount":0,"unmatchedCount":0,"invalidCount":0,"responseDurationMs":0,"persistenceDurationMs":0});
   let mut batch=None;
   // Fixed short delay is deliberately fixture-only. Production jitter and
   // signal-driven cancellation belong to the production runtime.
   let url=e["url"].as_str().unwrap();
   match acquire::fetch_observed(&http,url,maximum,&stop,||Duration::from_millis(if profile.production(){3000+(Utc::now().timestamp_subsec_nanos() as u64%2001)}else{5}),|attempt|{
    if let Some(writer)=archive.as_ref(){writer.observe(kind,url,attempt);}
   }){
    Err(err)=>{
     fail(&mut poll,err.code,err.code);poll["responseDurationMs"]=json!(err.duration_ms);
     if let Some(s)=err.status{poll["httpStatus"]=json!(s);}
    },
    Ok(acquired)=>{
     poll["httpStatus"]=json!(acquired.status);poll["responseBytes"]=json!(acquired.body.len());poll["responseDurationMs"]=json!(acquired.duration_ms);
     inc(&mut report,"responseBytes",acquired.body.len() as u64);
     let captured=capture_clock();
     poll["capturedAt"]=json!(captured);
     match decoder::decode(&acquired.body,kind){
      Err(code)=>fail(&mut poll,code,code),
      Ok(feed)=>{
       let request=identities(&feed,&captured)?;
       let at=DateTime::parse_from_rfc3339(&captured)?.timestamp_millis();
       ensure(&mut pg,&connect);
       let index=match pg.as_mut(){Some(db)=>cache.load(db,&request,at,false,false),None=>cache.offline(&request)};
       match index{
        Err(_)=>{static_mismatch=true;fail(&mut poll,"persistence_error","static.index_unavailable")},
        Ok((index,_))=>{
         let normalized=normalize_one(&feed,&captured,&index)?;
         if let Some(event) = quality.observe(&normalized) {
          quality_events.push(event);
         }
         poll["feedHeaderTimestamp"]=feed["headerTimestamp"].clone();poll["entityTotal"]=feed["entityTotal"].clone();
         for k in ["matchedMadrid","nonMadrid","unmatched","invalid"]{
          let field=format!("{k}Count");poll[&field]=normalized[&field].clone();inc(&mut report,k,normalized[&field].as_u64().unwrap_or(0));
         }
         matched+=normalized["matchedMadridCount"].as_u64().unwrap_or(0);
         matchable+=normalized["matchedMadridCount"].as_u64().unwrap_or(0)+normalized["unmatchedCount"].as_u64().unwrap_or(0);
         invalid+=normalized["invalidCount"].as_u64().unwrap_or(0);entities+=feed["entityTotal"].as_u64().unwrap_or(0);
         batch=Some(normalized);
        }
       }
      }
     }
    }
   }
   let completed=capture_clock();poll["completedAt"]=json!(completed);
   if poll["resultClass"]!="success"{successful=false;poll["capturedAt"]=json!(completed);}
   poll["idempotencyKey"]=json!(checksum(&poll));
   let(durable,postgres,inserted,repeated)=persist(&mut pg,&mut spool,&poll,batch.as_ref(),&connect)?;
   if postgres{inc(&mut report,"postgresPersistedFeeds",1)}else if durable{inc(&mut report,"spooledFeeds",1)}
   if !durable{successful=false}
   inc(&mut report,"evidenceInserted",inserted);inc(&mut report,"evidenceRepeated",repeated);
  }
  if successful&&polls>0{inc(&mut report,"successfulCycles",1);failures=0;last_success=Instant::now();}else{failures+=1;}
  let heartbeat_at=if successful&&polls>0&&!shutdown::requested(&stop){
   if let (Some(url),Some(client))=(heartbeat,heartbeat_client.as_ref()){
    match client.get(url).send(){Ok(response) if response.status().is_success()=>{heartbeat_delivered+=1;last_heartbeat=Instant::now();Some(capture_clock())},_=>{heartbeat_failed+=1;None}}
   }else{None}
  }else{None};
  let stats=spool.stats()?;
  let shed=stats.dropped_count>previous_dropped;previous_dropped=stats.dropped_count;
  let matching_rate=if matchable==0{1.0}else{matched as f64/matchable as f64};
  let malformed_rate=if entities==0{0.0}else{invalid as f64/entities as f64};
  let observation=|key:&str,active:bool,limit:u64,title:&str,body:String|json!({"incidentKey":key,"active":active,"threshold":limit,"title":title,"body":body});
  let mut matching=observation("ingest.matching_collapse",matching_rate<minimum,threshold,"Madrid matching rate collapsed",format!("Current matching rate: {matching_rate:.3}."));
  matching["recoveryObserved"]=json!(matching_rate>recovery_minimum);matching["recoveryThreshold"]=json!(recovery_threshold);
  if heartbeat.is_some()&&successful&&polls>0&&!shutdown::requested(&stop){
   let active=heartbeat_at.is_none();
   let body=if active{"Ingestion persisted durably but the external heartbeat failed."}else{"External heartbeat delivery succeeded again."};
   incidents.observe_runtime(pg.as_mut(),&observation("heartbeat.failure",active,threshold,"Heartbeat delivery failed",body.into()),smtp)?;
  }
  for o in [
   observation("ingest.repeated_failure",!successful,threshold,"Repeated ingestion failure",format!("{failures} consecutive cycle(s) have failed.")),
   matching,
   observation("ingest.malformed_spike",malformed_rate>malformed_maximum,threshold,"Malformed realtime entity spike",format!("Current malformed rate: {malformed_rate:.3}.")),
   observation("spool.growth",stats.size_bytes as f64/spool_capacity as f64>spool_warning,threshold,"SQLite spool growth",format!("Current spool size: {} bytes.",stats.size_bytes)),
   observation("spool.shedding",shed,1,"SQLite spool shed operations",format!("Dropped operation count: {}.",stats.dropped_count)),
   observation("spool.replay_failure",replay_failed,threshold,"SQLite replay failure","Ordered PostgreSQL replay did not complete.".into()),
   observation("static.version_mismatch",static_mismatch,threshold,"Realtime/static version mismatch","No usable active/previous static matching index was available.".into()),
   observation("ingest.stale",last_success.elapsed()>stale,threshold,"Successful ingestion is stale",format!("No successful durable cycle within {}ms.",stale.as_millis())),
   observation("heartbeat.stale",heartbeat.is_some()&&last_heartbeat.elapsed()>stale,threshold,"External heartbeat is stale",format!("No successful heartbeat within {}ms.",stale.as_millis())),
  ]{incidents.observe_runtime(pg.as_mut(),&o,smtp)?;}
  if let Some(db)=pg.as_mut(){
   let durable=successful.then(capture_clock);let postgres=if stats.pending_count==0{durable.clone()}else{None};
   let code=(!successful).then_some("cycle.failed");
   let args=[failures.to_string(),stats.pending_count.to_string(),stats.size_bytes.to_string(),stats.dropped_count.to_string()];
   if db.execute(HEALTH,&[&durable,&postgres,&args[0],&code,&args[1],&args[2],&args[3],&heartbeat_at]).is_err(){pg=None;}
  }
  if successful&&polls>0{if let Some(progress)=&progress{progress.mark();}}
  if service || fixture_start.is_some() {
   // Consumers acknowledge exactly one record per completed cycle.
   let mut record = json!({"event":"ingest.cycle","report":report,"spoolPending":stats.pending_count,
                          "heartbeatDelivered":heartbeat_delivered,"heartbeatFailed":heartbeat_failed});
   if !quality_events.is_empty() {
    record["evidenceQuality"] = Value::Array(quality_events);
   }
   eprintln!("{record}");
  }
  if fixture_start.is_some(){
   // Handshake isolates the protocol sample for this cycle before any
   // following cycle can send PostgreSQL traffic.
   let mut ack=String::new();
   if std::io::stdin().read_line(&mut ack)?==0||ack.trim()!="sampled"{return Err("fixture sample acknowledgement missing".into())}
  }else if cycles.is_none_or(|n|cycle+1<n){shutdown::wait(Duration::from_millis(interval).saturating_sub(cycle_start.elapsed()),&stop);}
 }
 if let Some(writer)=archive.take(){report["archive"]=writer.finish();}
 report["stoppedBySignal"]=json!(shutdown::requested(&stop));
 let stats=spool.stats()?;
 Ok(json!({"report":report,"spoolPending":stats.pending_count,"spoolDropped":stats.dropped_count,"heartbeatDelivered":heartbeat_delivered,"heartbeatFailed":heartbeat_failed}))
}

fn env_bool(key:&str,default:bool)->Result<bool>{
 match std::env::var(key).as_deref(){Ok("true")=>Ok(true),Ok("false")=>Ok(false),Ok("")|Err(_)=>Ok(default),_=>Err(format!("invalid {key}").into())}
}
fn env_ratio(key:&str,default:f64)->Result<f64>{
 let raw=std::env::var(key).ok().filter(|v|!v.trim().is_empty());
 let ratio=match raw{Some(v)=>v.parse::<f64>().map_err(|_|format!("invalid {key}"))?,None=>default};
 if !(0.0..=1.0).contains(&ratio){return Err(format!("invalid {key}").into())}
 Ok(ratio)
}
pub fn serve(once:bool,check_only:bool)->Result<Value>{
 use crate::db_connection::{RuntimeDb,env_integer};
 let profile=Profile::from_env()?;
 let archive=crate::archive_producer::options_from_env()?;
 let db=RuntimeDb::from_env("atodotren-worker-native")?;
 db.require_profile(profile)?;
 let mut endpoints=vec![];
 for (kind,key) in [("trip_updates","GTFS_RT_TRIP_UPDATES"),("vehicle_positions","GTFS_RT_VEHICLE_POSITIONS"),("service_alerts","GTFS_RT_SERVICE_ALERTS")]{
  let enabled=env_bool(&format!("{key}_ENABLED"),true)?;
  if !enabled{continue}
  let url=match std::env::var(format!("{key}_URL")){Ok(s)=>s,Err(_) if profile.production()=>format!("https://gtfsrt.renfe.com/{}.pb",if kind=="service_alerts"{"alerts"}else{kind}),Err(_)=>return Err(format!("{key}_URL required in audit mode").into())};
  if !profile.feed(&reqwest::Url::parse(&url).map_err(|_|"invalid feed URL")?){return Err("feed endpoint outside allowed profile".into())}
  endpoints.push(json!({"kind":kind,"enabled":true,"url":url}));
 }
 if endpoints.is_empty(){return Err("no enabled feed".into())}
 // Do not silently discard configured operational transports.
 for key in ["TELEGRAM_BOT_TOKEN","TELEGRAM_CHAT_ID"]{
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
  "heartbeatUrl":std::env::var("HEARTBEAT_URL").ok().filter(|s|!s.trim().is_empty()),
  "failureThreshold":env_integer("INGEST_ALERT_FAILURE_THRESHOLD",3,1,100)?,
  "staleAfterMs":env_integer("INGEST_STALE_AFTER_MS",120000,1,86400000)?,
  "matchingRateMinimum":env_ratio("INGEST_MATCHING_RATE_MINIMUM",0.02)?,
  "matchingRateRecoveryMinimum":env_ratio("INGEST_MATCHING_RATE_RECOVERY_MINIMUM",0.05)?,
  "matchingRecoveryThreshold":env_integer("INGEST_MATCHING_RECOVERY_THRESHOLD",3,1,100)?,
  "malformedRateMaximum":env_ratio("INGEST_MALFORMED_RATE_MAXIMUM",0.25)?,
  "spoolWarningRatio":env_ratio("SQLITE_SPOOL_WARNING_RATIO",0.75)?
 });
 if profile.production()&&std::env::var_os("ATODOTREN_AUDIT_CYCLES").is_some(){return Err("audit cycle limit is incompatible with production".into())}
 if let Some(url)=config["heartbeatUrl"].as_str(){if !profile.heartbeat(&reqwest::Url::parse(url).map_err(|_|"invalid heartbeat URL")?){return Err("heartbeat outside allowed profile".into())}}
 let cycles=if once{Some(1)}else if std::env::var_os("ATODOTREN_AUDIT_CYCLES").is_some(){Some(env_integer("ATODOTREN_AUDIT_CYCLES",60,1,1000)?)}else{None};
 let smtp=crate::smtp::Smtp::from_env(profile)?;
 if config["matchingRateMinimum"].as_f64().unwrap()>=config["matchingRateRecoveryMinimum"].as_f64().unwrap(){return Err("invalid matching recovery minimum".into())}
 if check_only{return Ok(json!({"ok":true,"profile":profile.name(),"service":"worker","enabledFeeds":endpoints.len(),"smtpConfigured":smtp.is_some(),"heartbeatConfigured":config["heartbeatUrl"].is_string(),"archiveConfigured":archive.is_some()}))}
 run_mode(&config,Path::new(&path),cycles,||db.connect(),true,smtp.as_ref(),profile,archive)
}

#[cfg(test)]
mod quality_tests {
    use super::*;

    #[test]
    fn missing_optional_delay_is_a_transition_not_a_repeated_error() {
        let mut quality = FeedQuality::default();
        let mut batch = json!({"feedKind":"trip_updates","operations":[],"filteredEntities":[
            {"stopUpdates":[{"relationship":"SCHEDULED","arrivalTime":100,"arrivalDelay":0}]}
        ]});
        assert_eq!(quality.observe(&batch).unwrap()["initial"], true);
        let empty = json!({"feedKind":"trip_updates","operations":[],"filteredEntities":[]});
        assert!(quality.observe(&empty).is_none());
        batch["filteredEntities"][0]["stopUpdates"][0].as_object_mut().unwrap().remove("arrivalDelay");
        let event = quality.observe(&batch).unwrap();
        assert_eq!(event["fieldsChanged"], true);
        assert_eq!(event["withArrivalDelay"], 0);
        assert!(quality.observe(&batch).is_none());
    }
}
