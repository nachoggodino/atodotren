//! Existing Telegram watchdog policy, ported without changing thresholds or
//! the ingestion incident owner. The database outage marker is process-local
//! because durable state cannot be accessed while PostgreSQL is unavailable.
use super::{format,notifications::{alert_once,delivered},report_core::{Result,instant,parse_instant},resources::{self,Collector},state::Store,transport::BotApi};
use chrono::{DateTime,Utc};
use serde_json::{json,Value};

pub struct Config {
    pub postgres_consecutive:u32,
    pub stale_ms:i64,
    pub cpu_ratio:f64,
    pub cpu_duration_ms:i64,
    pub memory_ratio:f64,
    pub memory_duration_ms:i64,
    pub disk_warning_ratio:f64,
    pub disk_critical_ratio:f64,
    pub static_age_days:f64,
}
#[derive(Default)]
pub struct Monitor {postgres_failures:u32,postgres_alert_sent:bool}
impl Monitor {
    // False means either the reporting database is unavailable or its recovery
    // notification still needs to be delivered. Do not query it in that cycle.
    pub fn postgres_available(&mut self,available:bool,api:&BotApi,chat:&str,config:&Config,now:DateTime<Utc>)->bool{
        if !available {
            self.postgres_failures=self.postgres_failures.saturating_add(1);
            if self.postgres_failures>=config.postgres_consecutive&&!self.postgres_alert_sent {
                let text=format::incident(&json!({"active":true,"key":"postgres.unavailable","openedAt":now.to_rfc3339_opts(chrono::SecondsFormat::Millis,true),
                    "observations":self.postgres_failures,"detail":"Reporting and durable bot state are unavailable until PostgreSQL recovers."}));
                self.postgres_alert_sent=api.send_message(chat,&text,&json!({"disableNotification":false,"parseMode":"HTML"})).is_ok();
            }
            return false;
        }
        if self.postgres_alert_sent {
            let text=format::incident(&json!({"active":false,"key":"postgres.unavailable","openedAt":now.to_rfc3339_opts(chrono::SecondsFormat::Millis,true),
                "recoveredAt":now.to_rfc3339_opts(chrono::SecondsFormat::Millis,true),"detail":"PostgreSQL reporting access is available again."}));
            if api.send_message(chat,&text,&json!({"disableNotification":false,"parseMode":"HTML"})).is_err(){return false;}
        }
        self.postgres_failures=0;self.postgres_alert_sent=false;true
    }
    pub fn evaluate(&mut self,store:&mut Store,api:&BotApi,chat:&str,collector:&mut Collector,config:&Config,now:DateTime<Utc>)->Result<()> {
        let available=store.report_rows("SELECT '{\"ok\":1}'::text",&[]).is_ok();
        if !self.postgres_available(available,api,chat,config,now){return Ok(());}
        let sample=collector.collect(store,now);
        let age=|row:Option<&Value>,key:&str|row.and_then(|r|parse_instant(&r[key])).map(|t|(now-t).num_milliseconds().max(0) as f64);
        let static_rows=store.report_rows("SELECT row_to_json(r)::text FROM (SELECT active_fetched_at FROM operations.report_static_age ORDER BY network_id LIMIT 1) r",&[]).ok();
        let ingest_rows=store.report_rows("SELECT row_to_json(r)::text FROM (SELECT last_durable_cycle_at FROM operations.report_ingest_health LIMIT 1) r",&[]).ok();
        let static_age=age(static_rows.as_ref().and_then(|r|r.first()),"active_fetched_at").map(|v|v/86_400_000.0);
        let durable_age=age(ingest_rows.as_ref().and_then(|r|r.first()),"last_durable_cycle_at");
        resources::record(store,&sample,now)?;
        self.observe_sample(store,api,chat,config,now,&sample,static_age,durable_age)
    }
    fn observe_sample(&mut self,store:&mut Store,api:&BotApi,chat:&str,config:&Config,now:DateTime<Utc>,sample:&Value,static_age:Option<f64>,durable_age:Option<f64>)->Result<()>{
        let cpu=resources::preferred(&sample["hostCpuRatio"],&sample["telegramProcessCpuRatio"]);
        let memory=resources::preferred(&sample["hostMemoryRatio"],&sample["telegramContainerMemoryRatio"]);
        let disk=resources::preferred(&sample["hostDiskFreeRatio"],&sample["spoolFreeRatio"]);
        let observations=[
            ("ingest.stale",durable_age,durable_age.is_some_and(|v|v>config.stale_ms as f64),true,0,"No recent successful durable ingestion"),
            ("resource.cpu",cpu,cpu.is_some_and(|v|v>config.cpu_ratio),true,config.cpu_duration_ms,"Sustained CPU pressure"),
            ("resource.memory",memory,memory.is_some_and(|v|v>config.memory_ratio),true,config.memory_duration_ms,"Sustained memory pressure"),
            ("resource.disk",disk,disk.is_some_and(|v|v<config.disk_warning_ratio),disk.is_some_and(|v|v<config.disk_critical_ratio),0,"Critical disk capacity"),
            ("static.stale",static_age,static_age.is_some_and(|v|v>config.static_age_days),true,0,"Static GTFS is stale"),
        ];
        for (key,value,active,critical,duration,title) in observations{
            let Some(value)=value else{continue};
            observe(store,api,chat,key,value,active,critical,duration,title,now)?;
        }
        Ok(())
    }
}
fn observe(store:&mut Store,api:&BotApi,chat:&str,key:&str,value:f64,active:bool,critical:bool,duration:i64,title:&str,now:DateTime<Utc>)->Result<()>{
    let at=now.to_rfc3339_opts(chrono::SecondsFormat::Millis,true);
    if !active {
        let rows=store.report_rows("WITH r AS (UPDATE operations.telegram_monitor_episode SET is_open=false,recovered_at=$2::text::timestamptz,last_observed_at=$2::text::timestamptz WHERE monitor_key=$1 AND is_open RETURNING *) SELECT row_to_json(r)::text FROM r",&[&key,&at])?;
        let Some(row)=rows.first() else{return Ok(())};
        let opened=instant(&row["opened_at"]).ok_or("missing monitor timestamp")?;
        let episode=format!("{key}:{opened}");
        if delivered(store,&format!("monitor:active:{episode}"))? {
            let text=format::incident(&json!({"active":false,"key":key,"openedAt":opened,
                "recoveredAt":row["recovered_at"],"detail":format!("{title} has recovered.")}));
            alert_once(store,api,chat,&format!("monitor:recovery:{episode}"),"monitor_recovery",&text,now)?;
        }
        return Ok(());
    }
    let rows=store.report_rows("WITH r AS (INSERT INTO operations.telegram_monitor_episode(monitor_key,opened_at,last_observed_at,consecutive_count,is_open,recovered_at) VALUES($1,$2::text::timestamptz,$2::text::timestamptz,1,true,NULL) ON CONFLICT(monitor_key) DO UPDATE SET opened_at=CASE WHEN operations.telegram_monitor_episode.is_open THEN operations.telegram_monitor_episode.opened_at ELSE EXCLUDED.opened_at END,last_observed_at=EXCLUDED.last_observed_at,consecutive_count=CASE WHEN operations.telegram_monitor_episode.is_open THEN operations.telegram_monitor_episode.consecutive_count+1 ELSE 1 END,is_open=true,recovered_at=NULL RETURNING *) SELECT row_to_json(r)::text FROM r",&[&key,&at])?;
    let Some(row)=rows.first() else{return Ok(())};
    if !critical{return Ok(());}
    let opened_at=parse_instant(&row["opened_at"]).ok_or("missing monitor timestamp")?;
    if (now-opened_at).num_milliseconds()<duration{return Ok(());}
    let opened=instant(&row["opened_at"]).ok_or("missing monitor timestamp")?;
    let text=format::incident(&json!({"active":true,"key":key,"openedAt":opened,"observations":row["consecutive_count"],
        "detail":format!("{title}. Current measured value: {value:.3}.")}));
    alert_once(store,api,chat,&format!("monitor:active:{key}:{opened}"),"monitor_active",&text,now)
}
#[cfg(not(feature="production-candidate"))]
pub fn run(f:&Value)->Result<Value>{
    let mut store=super::state::connect_local()?;
    let api=BotApi::new(f["base"].as_str().ok_or("base")?,"fake-token",true).map_err(|_|"invalid local Telegram fixture")?;
    let config=Config{postgres_consecutive:3,stale_ms:300_000,cpu_ratio:0.9,cpu_duration_ms:900_000,
        memory_ratio:0.85,memory_duration_ms:600_000,disk_warning_ratio:0.15,disk_critical_ratio:0.08,static_age_days:8.0};
    let mut monitor=Monitor::default();
    let mut collector=Collector::new("/nonexistent/telegram-fixture.sqlite".into(),None);
    let mut out=Vec::new();
    for a in f["actions"].as_array().ok_or("actions")?{
        let now=DateTime::parse_from_rfc3339(a["at"].as_str().ok_or("at")?)?.with_timezone(&Utc);
        let value=match a["op"].as_str(){
            Some("postgres")=>Ok(json!(monitor.postgres_available(a["available"]==true,&api,"202",&config,now))),
            Some("sample")=>monitor.observe_sample(&mut store,&api,"202",&config,now,&a["sample"],a["staticAgeDays"].as_f64(),a["durableAgeMs"].as_f64()).map(|_|Value::Null),
            Some("evaluate")=>monitor.evaluate(&mut store,&api,"202",&mut collector,&config,now).map(|_|Value::Null),
            _=>return Err("unknown Telegram monitor action".into())
        };
        out.push(match value{Ok(v)=>json!({"ok":v}),Err(e)=>json!({"error":e.to_string()})});
    }
    Ok(json!(out))
}
