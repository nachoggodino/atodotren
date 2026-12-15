//! Telegram daemon orchestration. The audit entrypoint runs the same poll and
//! maintenance loops against a disposable database and loopback Bot API.
//! The production entrypoint shares these loops and uses verified Neon TLS.
use super::{commands,monitor,notifications,policy,report_core::{self,Result},resources::Collector,state::Store,transport::BotApi};
#[cfg(not(feature="production-candidate"))]
use super::state;
use crate::shutdown;
use chrono::Utc;
use serde_json::{json,Value};
use std::{collections::BTreeMap,path::PathBuf,sync::{Mutex,atomic::{AtomicBool,Ordering}},thread,time::{Duration,Instant}};

const DATABASE_RETRY_MS:u64=5000;
const UNAVAILABLE_TEXT:&str="Reporting database unavailable. The bot is still polling; retry after PostgreSQL recovers.";
const REPORT_FAILED:&str="The report could not be produced. Use /status and retry after the underlying data issue is resolved.";

#[derive(Default)]
struct Fallback{
    notices:BTreeMap<i64,()>,
    sent:BTreeMap<i64,(String,i64)>,
}
impl Fallback{
    fn trim<T>(map:&mut BTreeMap<i64,T>){while map.len()>100{map.pop_first();}}
    fn notice(&mut self,id:i64,api:&BotApi,chat:&str){
        if !self.notices.contains_key(&id)&&api.send_message(chat,UNAVAILABLE_TEXT,&json!({"disableNotification":false})).is_ok(){
            self.notices.insert(id,());Self::trim(&mut self.notices);
        }
    }
    fn sent(&mut self,id:i64,key:String,message_id:i64){self.sent.insert(id,(key,message_id));Self::trim(&mut self.sent);}
    fn clear(&mut self,id:i64){self.notices.remove(&id);self.sent.remove(&id);}
}
enum Outcome{Handled,Retry(u64),Reconnect}
fn db_unavailable(error:&(dyn std::error::Error+'static))->bool{
    if let Some(pg)=error.downcast_ref::<postgres::Error>(){
        if pg.is_closed(){return true;}
        if let Some(code)=pg.code(){
            let code=code.code();
            return code.starts_with("08")||matches!(code,"57P01"|"57P02"|"57P03");
        }
        // Transport/connection errors do not have a SQLSTATE.
        return pg.as_db_error().is_none();
    }
    false
}
pub(super) struct Config {
    user:String,chat:String,version:String,poll_timeout:u64,
    maintenance_interval:Duration, database_retry:Duration,
    thresholds:Value, notification:notifications::NotificationConfig,
    monitor:monitor::Config, health:PathBuf,
    fixed_now:Option<chrono::DateTime<Utc>>,
    database:Option<crate::db_connection::RuntimeDb>, retention_days:i32, callback_ttl_ms:i64,
}
impl Config{
    fn now(&self)->chrono::DateTime<Utc>{self.fixed_now.unwrap_or_else(Utc::now)}
    fn connect(&self)->Result<Store>{
        if let Some(db)=&self.database{
            Store::new(db.connect_telegram()?,self.version.clone(),self.retention_days,self.callback_ttl_ms)
        }else{
            #[cfg(not(feature="production-candidate"))]
            {state::connect_local()}
            #[cfg(feature="production-candidate")]
            {Err("missing production Telegram database".into())}
        }
    }
}
fn process(store:&mut Store,api:&BotApi,collector:&Mutex<Collector>,config:&Config,update:&Value,id:i64,fallback:&mut Fallback)->Result<Outcome>{
    if !policy::authorized(update,&config.user,&config.chat){return Ok(Outcome::Handled);}
    if let Some((key,message_id))=fallback.sent.get(&id){
        // A send succeeded before its durable marker. Reconcile it before
        // ever sending again, including after a lost PostgreSQL session.
        match store.mark_delivered(key,*message_id){
            Ok(())=>return Ok(Outcome::Handled),
            Err(error) if db_unavailable(error.as_ref())=>return Ok(Outcome::Reconnect),
            Err(error)=>return Err(error),
        }
    }
    let previous=match store.delivery_for_update(id){
        Ok(row)=>row,
        Err(error) if db_unavailable(error.as_ref())=>{fallback.notice(id,api,&config.chat);return Ok(Outcome::Reconnect);},
        Err(error)=>return Err(error)
    };
    let now=config.now();
    if let Some(row)=previous{
        let attempts=u32::try_from(row.attempts)?;
        if row.delivered||policy::abandoned(row.delivered,attempts,row.failure_class.as_deref()){return Ok(Outcome::Handled);}
        if let Some(wait)=policy::retry_wait(row.delivered,attempts,row.last_attempt_at_ms,row.failure_class.as_deref(),now.timestamp_millis()){
            if wait>0{return Ok(Outcome::Retry(wait));}
        }
    }
    let callback=update.get("callback_query").filter(|v|!v.is_null());
    let response=if let Some(callback)=callback{
        commands::callback(store,callback["data"].as_str().unwrap_or(""),now)
    }else{
        match report_core::parse_command(update["message"]["text"].as_str().unwrap_or(""),now){
            Ok(command)=>{
                let mut collector=collector.lock().map_err(|_|"resource collector lock poisoned")?;
                commands::execute(store,&mut collector,&config.thresholds,&command,now)
            },
            Err(error)=>Ok(json!({"text":format!("{error}\nUse /help for supported syntax.")})),
        }
    };
    let response=match response{
        Ok(response)=>response,
        Err(error) if db_unavailable(error.as_ref())=>{fallback.notice(id,api,&config.chat);return Ok(Outcome::Reconnect);},
        Err(_)=>json!({"text":REPORT_FAILED})
    };
    let key=format!("command:{id}:{}",config.version);
    let reserved=match store.reserve(&key,"command",Some(id),None){
        Ok(row)=>row,
        Err(error) if db_unavailable(error.as_ref())=>{fallback.notice(id,api,&config.chat);return Ok(Outcome::Reconnect);},
        Err(error)=>return Err(error),
    };
    if reserved.delivered{return Ok(Outcome::Handled);}
    let text=response["text"].as_str().ok_or("missing response text")?;
    match api.send_message(&config.chat,text,&response){
        Ok(sent)=>{
            let message_id=sent["message_id"].as_i64().ok_or("missing message id")?;
            fallback.sent(id,key.clone(),message_id);
            match store.mark_delivered(&key,message_id){
                Ok(())=>{},
                Err(error) if db_unavailable(error.as_ref())=>return Ok(Outcome::Reconnect),
                Err(error)=>return Err(error),
            }
            // Callback acknowledgement is best-effort after the durable send.
            // A failed acknowledgement must never cause a duplicate message.
            if let Some(callback_id)=callback.and_then(|v|v["id"].as_str()){let _=api.answer_callback_query(callback_id);}
            Ok(Outcome::Handled)
        },
        Err(error)=>{
            let (abandon,delay,failure)=policy::classify(&error,u32::try_from(reserved.attempts)?);
            store.mark_failed(&key,&failure)?;
            Ok(if abandon{Outcome::Handled}else{Outcome::Retry(delay)})
        }
    }
}
fn health(path:&PathBuf){
    // Rename prevents readers seeing a partially written JSON document.
    let temp=path.with_extension("tmp");
    use std::{io::Write,os::unix::fs::OpenOptionsExt};
    if let Ok(mut file)=std::fs::OpenOptions::new().create(true).truncate(true).write(true).mode(0o600).open(&temp){
        if writeln!(file,"{}",json!({"lastProgressAtMs":Utc::now().timestamp_millis()})).is_ok(){let _=std::fs::rename(temp,path);}
    }
}
fn jitter()->f64{
    let mut bytes=[0u8;4];
    if rustls::crypto::ring::default_provider().secure_random.fill(&mut bytes).is_err(){return 0.0;}
    f64::from(u32::from_ne_bytes(bytes))/f64::from(u32::MAX)
}
fn connect_locked(config:&Config)->Result<Store>{
    let mut store=config.connect()?;
    if !store.acquire_lock()?{return Err("another Telegram instance owns the advisory lock".into());}
    Ok(store)
}
fn log(event:&str){eprintln!("{}",json!({"service":"atodotren-telegram","event":event}));}
fn maintenance_loop(api:&BotApi,config:&Config,collector:&Mutex<Collector>,stop:&AtomicBool,owned:&AtomicBool){
    let mut store=None;
    let mut monitor=monitor::Monitor::default();
    while !shutdown::requested(stop){
        if store.is_none(){store=config.connect().ok();}
        let available=store.as_mut().is_some_and(|s|s.report_rows("SELECT '{\"ok\":1}'::text",&[]).is_ok());
        if !available{store=None;}
        // Process-local PostgreSQL notice remains available during an outage.
        // On recovery, durable tasks must wait for the polling owner to
        // reacquire its advisory lock before sending any further messages.
        if !available||owned.load(Ordering::Acquire){
            let now=config.now();
            let ready=monitor.postgres_available(available,api,&config.chat,&config.monitor,now);
            if ready&&owned.load(Ordering::Acquire){
                if let Some(s)=store.as_mut(){
                    // Each task is isolated, as in the TypeScript service.
                    if notifications::ingestion_incidents(s,api,&config.notification,now).is_err(){log("telegram.incidents_failed");}
                    if let Ok(mut c)=collector.lock(){
                        if monitor.evaluate(s,api,&config.chat,&mut c,&config.monitor,now).is_err(){log("telegram.monitor_failed");}
                        if notifications::digest_check(s,api,&mut c,&config.notification,now).is_err(){log("telegram.digest_failed");}
                    }
                    if s.prune().is_err(){log("telegram.prune_failed");}
                }
            }
        }
        shutdown::wait(config.maintenance_interval,stop);
    }
}
fn polling_loop(store:Store,api:&BotApi,config:&Config,collector:&Mutex<Collector>,stop:&AtomicBool,owned:&AtomicBool,max_polls:usize)->Result<Value>{
    let mut session=Some(store);
    let mut offset=session.as_mut().unwrap().next_update_id()?;
    let mut fallback=Fallback::default();
    let mut backoff=policy::PollBackoff::default();
    let(mut polls,mut handled,mut reconnects,mut failures)=(0,0,0,0);
    while !shutdown::requested(stop)&&polls<max_polls{
        if session.is_none(){
            // The previous session cannot own the lock anymore. Reconnect
            // before a new getUpdates call, never advance an uncommitted offset.
            match connect_locked(config){
                Ok(mut next)=>{offset=next.next_update_id()?;session=Some(next);owned.store(true,Ordering::Release);reconnects+=1;},
                Err(error) if error.to_string()=="another Telegram instance owns the advisory lock"=>return Err(error),
                Err(_)=>{shutdown::wait(config.database_retry,stop);continue;}
            }
        }
        let store=session.as_mut().unwrap();
        if store.report_rows("SELECT '{\"ok\":1}'::text",&[]).is_err(){
            owned.store(false,Ordering::Release);session=None;continue;
        }
        polls+=1;
        let updates=match api.get_updates(offset,config.poll_timeout){
            Ok(updates)=>{backoff.success();updates},
            Err(error)=>{failures+=1;let delay=backoff.failure(&error,jitter());shutdown::wait(Duration::from_millis(delay),stop);continue;}
        };
        health(&config.health);
        for update in updates.as_array().ok_or("invalid updates")?{
            if shutdown::requested(stop){break;}
            let Some(id)=update["update_id"].as_i64().filter(|n|*n>=offset&&*n<9_007_199_254_740_991)else{continue};
            let outcome=process(store,api,collector,config,update,id,&mut fallback);
            let outcome=match outcome{
                Ok(value)=>value,
                Err(error) if db_unavailable(error.as_ref())=>Outcome::Reconnect,
                Err(_)=>{log("telegram.update_failed");Outcome::Retry(DATABASE_RETRY_MS)}
            };
            match outcome{
                Outcome::Handled=>{
                    if store.confirm_update(id).is_err(){
                        owned.store(false,Ordering::Release);session=None;break;
                    }
                    fallback.clear(id);offset=offset.max(id+1);handled+=1;
                },
                Outcome::Retry(delay)=>{shutdown::wait(Duration::from_millis(delay),stop);break;},
                Outcome::Reconnect=>{owned.store(false,Ordering::Release);session=None;break;}
            }
        }
    }
    owned.store(false,Ordering::Release);
    // Session drop releases the lock even after PostgreSQL disconnect.
    Ok(json!({"polls":polls,"handled":handled,"reconnects":reconnects,"pollFailures":failures,"offset":offset}))
}
#[cfg(not(feature="production-candidate"))]
pub fn run(f:&Value)->Result<Value>{
    // All credentials and host choices are fixed to the existing isolated CI
    // fixtures, never inherited from live Telegram or Neon configuration.
    let api=BotApi::new(f["base"].as_str().ok_or("base")?,"fake-token",true).map_err(|_|"invalid local Telegram fixture")?;
    let max_polls=f["maxPolls"].as_u64().filter(|n|(1..=1000).contains(n)).ok_or("maxPolls")? as usize;
    let maintenance_ms=f["maintenanceMs"].as_u64().filter(|n|(20..=60_000).contains(n)).unwrap_or(60_000);
    let thresholds=json!({"cpuRatio":0.9,"memoryRatio":0.85,"diskWarningRatio":0.15,"diskCriticalRatio":0.08});
    let config=Config{user:"101".into(),chat:"202".into(),version:"pilot-v1".into(),poll_timeout:1,
        maintenance_interval:Duration::from_millis(maintenance_ms),database_retry:Duration::from_millis(100),
        thresholds:thresholds.clone(),notification:notifications::NotificationConfig{chat:"202".into(),report_version:"pilot-v1".into(),
            ready:240,target:300,blocked:390,ingestion_consecutive:3,spool_backlog_ms:300_000,thresholds},
        monitor:monitor::Config{postgres_consecutive:3,stale_ms:120_000,cpu_ratio:0.9,cpu_duration_ms:900_000,memory_ratio:0.85,memory_duration_ms:600_000,disk_warning_ratio:0.15,disk_critical_ratio:0.08,static_age_days:8.0},
        health:PathBuf::from(f["health"].as_str().ok_or("health path")?),
        fixed_now:f["fixedNow"].as_str().map(chrono::DateTime::parse_from_rfc3339).transpose()?.map(|at|at.with_timezone(&Utc)),
        database:None,retention_days:45,callback_ttl_ms:60_000};
    serve(config,api,Collector::new("/nonexistent/telegram-fixture.sqlite".into(),None),max_polls)
}
fn serve(config:Config,api:BotApi,collector:Collector,max_polls:usize)->Result<Value>{
    let stop=shutdown::install()?;
    match std::fs::remove_file(&config.health){
        Ok(())=>{},
        Err(error) if error.kind()==std::io::ErrorKind::NotFound=>{},
        Err(_)=>return Err("Telegram health marker could not be reset".into())
    }
    let store=connect_locked(&config)?;
    api.assert_long_polling_available().map_err(|e|e.name())?;
    api.register_commands(&config.chat).map_err(|e|e.name())?;
    health(&config.health);
    let owned=AtomicBool::new(true);
    let collector=Mutex::new(collector);
    let started=Instant::now();
    let result=thread::scope(|scope|{
        let maintenance=scope.spawn(||maintenance_loop(&api,&config,&collector,&stop,&owned));
        let result=polling_loop(store,&api,&config,&collector,&stop,&owned,max_polls);
        stop.store(true,Ordering::Release);
        maintenance.join().map_err(|_|"Telegram maintenance panicked")?;
        result
    })?;
    Ok(json!({"loop":result,"elapsedMs":started.elapsed().as_millis()}))
}


// Environment-driven CLI uses the same service in both profiles. The audit
// binary is loopback-only and uses disposable credentials; the production
// binary cannot use Telegram audit endpoints.
mod cli {
    use super::*;
    use crate::{db_connection::{RuntimeDb,env_integer},runtime_profile::Profile};
    use std::env;
    const HEALTH_PATH:&str="/app/health/telegram.json";
    const TEST_TEXT:&str="Atodotren TEST notification · manual one-shot Telegram delivery check. No operational incident was created.";
    fn value(key:&str)->Option<String>{env::var(key).ok().map(|s|s.trim().to_owned()).filter(|s|!s.is_empty())}
    fn flag(key:&str)->Result<bool>{match value(key).as_deref(){None|Some("false")=>Ok(false),Some("true")=>Ok(true),_=>Err(format!("invalid {key}").into())}}
    fn integer(key:&str,default:u64,min:u64,max:u64)->Result<u64>{env_integer(key,default,min,max)}
    fn ratio(key:&str,default:f64)->Result<f64>{
        let n=match value(key){Some(s)=>s.parse::<f64>().map_err(|_|format!("invalid {key}"))?,None=>default};
        if !(0.0..=1.0).contains(&n){return Err(format!("invalid {key}").into());}
        Ok(n)
    }
    fn minute(key:&str,default:&str)->Result<u32>{
        let s=value(key).unwrap_or_else(||default.into());
        let bytes=s.as_bytes();
        if bytes.len()!=5||bytes[2]!=b':'||!bytes.iter().enumerate().all(|(i,b)|i==2||b.is_ascii_digit()){
            return Err(format!("invalid {key}").into());
        }
        let h:u32=s[..2].parse()?;let m:u32=s[3..].parse()?;
        if h>23||m>59{return Err(format!("invalid {key}").into());}
        Ok(h*60+m)
    }
    fn id(key:&str)->Result<String>{
        let raw=value(key).ok_or_else(||format!("{key} required"))?;
        let n=raw.parse::<i64>().map_err(|_|format!("invalid {key}"))?;
        if n==0||n.unsigned_abs()>9_007_199_254_740_991||n.to_string()!=raw{return Err(format!("invalid {key}").into());}
        Ok(raw)
    }
    fn profile()->Result<Profile>{
        let p=Profile::from_env()?;
        if cfg!(feature="production-candidate")&&!p.production(){return Err("Telegram requires the production profile".into());}
        Ok(p)
    }
    fn delivery(profile:Profile)->Result<(BotApi,String,String)>{
        let token=value("TELEGRAM_BOT_TOKEN").ok_or("TELEGRAM_BOT_TOKEN required")?;
        let user=id("TELEGRAM_ALLOWED_USER_ID")?;let chat=id("TELEGRAM_PRIVATE_CHAT_ID")?;
        let base=value("TELEGRAM_API_BASE_URL").unwrap_or_else(||"https://api.telegram.org".into());
        if !profile.production()&&token!="ci-fake-token"{return Err("Telegram audit requires fixture token".into());}
        let api=BotApi::new(&base,&token,!profile.production()).map_err(|e|e.name())?;
        Ok((api,user,chat))
    }
    fn load(profile:Profile)->Result<(Config,BotApi,Collector)>{
        let (api,user,chat)=delivery(profile)?;
        let database=RuntimeDb::telegram_from_env(profile)?;
        let version=value("TELEGRAM_REPORT_VERSION").unwrap_or_else(||"pilot-v1".into());
        if !(1..=40).contains(&version.len())||!version.bytes().all(|b|b.is_ascii_lowercase()||b.is_ascii_digit()||matches!(b,b'_'|b'.'|b'-')){
            return Err("invalid TELEGRAM_REPORT_VERSION".into());
        }
        let ready=minute("TELEGRAM_DIGEST_READY_TIME","04:00")?;
        let target=minute("TELEGRAM_DIGEST_TARGET_TIME","05:00")?;
        let blocked=minute("TELEGRAM_DIGEST_BLOCKED_TIME","06:30")?;
        if !(ready<target&&target<blocked){return Err("invalid Telegram digest order".into());}
        let cpu=ratio("TELEGRAM_ALERT_CPU_RATIO",0.9)?;
        let memory=ratio("TELEGRAM_ALERT_MEMORY_RATIO",0.85)?;
        let warning=ratio("TELEGRAM_ALERT_DISK_WARNING_RATIO",0.15)?;
        let critical=ratio("TELEGRAM_ALERT_DISK_CRITICAL_RATIO",0.08)?;
        if critical>=warning{return Err("invalid Telegram disk threshold order".into());}
        let thresholds=json!({"cpuRatio":cpu,"memoryRatio":memory,"diskWarningRatio":warning,"diskCriticalRatio":critical});
        let host=if flag("TELEGRAM_HOST_METRICS_ENABLED")?{
            let proc=PathBuf::from(value("TELEGRAM_HOST_PROC_PATH").ok_or("TELEGRAM_HOST_PROC_PATH required")?);
            let root=PathBuf::from(value("TELEGRAM_HOST_ROOT_PATH").ok_or("TELEGRAM_HOST_ROOT_PATH required")?);
            if !proc.is_absolute()||!root.is_absolute(){return Err("Telegram host metrics require absolute read-only mount paths".into());}
            Some((proc,root))
        }else{None};
        let notification=notifications::NotificationConfig{chat:chat.clone(),report_version:version.clone(),
            ready,target,blocked,ingestion_consecutive:integer("INGEST_ALERT_FAILURE_THRESHOLD",3,1,100)? as u32,
            spool_backlog_ms:integer("TELEGRAM_ALERT_SPOOL_BACKLOG_MS",300000,60000,3600000)? as i64,
            thresholds:thresholds.clone()};
        let monitor=monitor::Config{
            postgres_consecutive:integer("TELEGRAM_ALERT_POSTGRES_CONSECUTIVE",3,1,20)? as u32,
            stale_ms:integer("INGEST_STALE_AFTER_MS",120000,1,86400000)? as i64,
            cpu_ratio:cpu,cpu_duration_ms:integer("TELEGRAM_ALERT_CPU_DURATION_MS",900000,60000,3600000)? as i64,
            memory_ratio:memory,memory_duration_ms:integer("TELEGRAM_ALERT_MEMORY_DURATION_MS",600000,60000,3600000)? as i64,
            disk_warning_ratio:warning,disk_critical_ratio:critical,static_age_days:integer("TELEGRAM_ALERT_STATIC_AGE_DAYS",8,1,30)? as f64};
        let config=Config{user,chat,version,poll_timeout:integer("TELEGRAM_POLL_TIMEOUT_SECONDS",25,1,50)?,
            maintenance_interval:Duration::from_secs(60),database_retry:Duration::from_millis(DATABASE_RETRY_MS),
            thresholds,notification,monitor,health:HEALTH_PATH.into(),fixed_now:None,database:Some(database),
            retention_days:integer("TELEGRAM_STATE_RETENTION_DAYS",45,7,180)? as i32,
            callback_ttl_ms:integer("TELEGRAM_CALLBACK_TTL_MS",600000,60000,3600000)? as i64};
        Ok((config,api,Collector::new("/spool/realtime.sqlite".into(),host)))
    }
    pub fn config_check()->Result<Value>{
        let profile=profile()?;
        let enabled=flag("TELEGRAM_OPERATIONS_ENABLED")?;
        if !enabled{return Ok(json!({"ok":true,"service":"telegram","enabled":false}));}
        let (c,_,_)=load(profile)?;
        Ok(json!({"ok":true,"service":"telegram","enabled":true,"pollTimeoutSeconds":c.poll_timeout,
            "reportVersion":c.version,"retentionDays":c.retention_days,"callbackTtlMs":c.callback_ttl_ms,"digestMinutes":[c.notification.ready,c.notification.target,c.notification.blocked]}))
    }
    pub fn healthcheck()->Result<Value>{
        profile()?;
        if !flag("TELEGRAM_OPERATIONS_ENABLED")?{return Ok(json!({"ok":true,"service":"telegram","enabled":false}));}
        let raw=std::fs::read(HEALTH_PATH)?;
        let marker:Value=serde_json::from_slice(&raw)?;
        let at=marker["lastProgressAtMs"].as_i64().ok_or("invalid Telegram health marker")?;
        let age=Utc::now().timestamp_millis().checked_sub(at).ok_or("invalid Telegram health age")?;
        let maximum=integer("TELEGRAM_POLL_TIMEOUT_SECONDS",25,1,50)?*1000+30000;
        if age<0||age as u64>maximum{return Err("Telegram polling progress stale".into());}
        Ok(json!({"ok":true,"service":"telegram","ageMs":age,"maximumAgeMs":maximum}))
    }
    pub fn start()->Result<Value>{
        let profile=profile()?;
        if !flag("TELEGRAM_OPERATIONS_ENABLED")?{
            let stop=shutdown::install()?;log("telegram.disabled");
            while !shutdown::requested(&stop){shutdown::wait(Duration::from_secs(60),&stop);}
            return Ok(json!({"service":"telegram","enabled":false}));
        }
        let (config,api,collector)=load(profile)?;
        serve(config,api,collector,usize::MAX)
    }
    pub fn test_notification()->Result<Value>{
        let profile=profile()?;
        let (api,_,chat)=delivery(profile)?;
        api.send_message(&chat,TEST_TEXT,&json!({"disableNotification":false})).map_err(|e|e.name())?;
        Ok(json!({"ok":true,"service":"telegram","testNotification":true}))
    }
}
pub use cli::{config_check,healthcheck,start,test_notification};
