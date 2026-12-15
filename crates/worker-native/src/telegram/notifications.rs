//! Telegram-only scheduled reports and notification delivery. Uses existing
//! reporting views and ledger, never changes ingestion or maintenance data.
use super::{format,policy,report,report_core::{self,Result,scalar,num,instant,parse_instant},resources::{self,Collector},state::Store,transport::BotApi};
use chrono::{DateTime,Days,Utc};
use serde_json::{json,Value};

pub struct NotificationConfig {
    pub chat:String,
    pub report_version:String,
    pub ready:u32,
    pub target:u32,
    pub blocked:u32,
    pub ingestion_consecutive:u32,
    pub spool_backlog_ms:i64,
    pub thresholds:Value,
}
fn eligible(row:&Value,config:&NotificationConfig,now:DateTime<Utc>)->bool {
    match row["incident_key"].as_str().unwrap_or("") {
        "spool.shedding"=>true,
        "ingest.repeated_failure"|"ingest.matching_collapse"|"ingest.malformed_spike"|"spool.replay_failure"|"static.version_mismatch"=>
            num(&row["occurrence_count"])>=f64::from(config.ingestion_consecutive),
        "spool.growth"=>parse_instant(&row["opened_at"]).is_some_and(|at|(now-at).num_milliseconds()>=config.spool_backlog_ms),
        _=>false // ingest.stale belongs only to the independent Telegram monitor.
    }
}
fn pending(store:&mut Store,key:&str,now:DateTime<Utc>)->Result<bool>{
    let Some(row)=store.delivery(key)? else{return Ok(true)};
    let attempts=u32::try_from(row.attempts)?;
    if row.delivered||policy::abandoned(row.delivered,attempts,row.failure_class.as_deref()){return Ok(false);}
    Ok(policy::retry_wait(row.delivered,attempts,row.last_attempt_at_ms,row.failure_class.as_deref(),now.timestamp_millis()).unwrap_or(0)==0)
}
pub(super) fn delivered(store:&mut Store,key:&str)->Result<bool>{
    Ok(store.delivery(key)?.is_some_and(|r|r.delivered))
}
// Keep the previous alert policy: retry failed sends on later maintenance
// cycles, and only send recovery for a successfully delivered active episode.
pub(super) fn alert_once(store:&mut Store,api:&BotApi,chat:&str,key:&str,kind:&str,text:&str,now:DateTime<Utc>)->Result<()> {
    if !pending(store,key,now)?{return Ok(());}
    let reservation=store.reserve(key,kind,None,None)?;
    if reservation.delivered||reservation.attempts>policy::MAX_ATTEMPTS as i32{return Ok(());}
    match api.send_message(chat,text,&json!({"disableNotification":false,"parseMode":"HTML"})){
        Ok(sent)=>store.mark_delivered(key,sent["message_id"].as_i64().ok_or("missing message id")?)?,
        Err(error)=>store.mark_failed(key,error.name())?,
    }
    Ok(())
}
pub fn ingestion_incidents(store:&mut Store,api:&BotApi,config:&NotificationConfig,now:DateTime<Utc>)->Result<()>{
    let rows=store.report_rows("SELECT row_to_json(r)::text FROM (SELECT * FROM operations.report_incident_episode WHERE is_open OR recovered_at>=clock_timestamp()-interval '48 hours' ORDER BY last_observed_at DESC LIMIT 50) r",&[])?;
    for row in rows{
        if !eligible(&row,config,now){continue;}
        let key=row["incident_key"].as_str().ok_or("missing incident key")?;
        let opened=instant(&row["opened_at"]).ok_or("missing incident timestamp")?;
        let episode=format!("{key}:{opened}");
        let active_key=format!("incident:active:{episode}");
        let active=row["is_open"]==true;
        if active{
            alert_once(store,api,&config.chat,&active_key,"incident_active",&format::incident(&json!({
                "active":true,"key":key,"openedAt":opened,"observations":row["occurrence_count"]
            })),now)?;
        }else if delivered(store,&active_key)?{
            alert_once(store,api,&config.chat,&format!("incident:recovery:{episode}"),"incident_recovery",&format::incident(&json!({
                "active":false,"key":key,"openedAt":opened,"recoveredAt":row["recovered_at"]
            })),now)?;
        }
    }
    Ok(())
}
fn short_status(status:&Value)->String{
    let ingestion=&status["ingestion"];
    let open=scalar(&status["openIncidents"]);
    let monitors=status["openMonitorEpisodes"].as_array().map(Vec::len).unwrap_or(0);
    if ingestion.is_null(){return format!("⚪ Ingestion unavailable · {open} ingestion incidents · {monitors} bot monitors");}
    let signal=if num(&status["openIncidents"])==0.0&&monitors==0{"🟢"}else{"🟠"};
    format!("{signal} Latest durable <b>{}</b>\nSpool <b>{} pending</b> · incidents <b>{open}</b> · monitors <b>{monitors}</b>",
        format::format_instant(&ingestion["last_durable_cycle_at"]),format::escape(&scalar(&ingestion["spool_pending_count"])))
}
pub fn digest_check(store:&mut Store,api:&BotApi,collector:&mut Collector,config:&NotificationConfig,now:DateTime<Utc>)->Result<&'static str>{
    let minute=policy::madrid_minute(now);
    if minute<config.ready{return Ok("before-readiness");}
    let current=report_core::service_date(now);
    let date=current.checked_sub_days(Days::new(1)).ok_or("invalid service date")?.to_string();
    let daily=report::daily(store,&date,now)?;
    let finalized=daily["finalization"]["status"]=="verified"&&
        (minute<config.blocked||policy::ready_by_cutoff(parse_instant(&daily["finalization"]["finalizedAt"]),current,config.blocked));
    let decision=policy::digest(now,finalized,config.ready,config.target,config.blocked);
    if !matches!(decision,"normal"|"provisional"){return Ok(decision);}
    let key=format!("digest:{date}:{}",config.report_version);
    if !pending(store,&key,now)?{return Ok(decision);}
    let kind=if decision=="normal"{"digest_normal"}else{"digest_provisional"};
    let reservation=store.reserve(&key,kind,None,Some(&date))?;
    if reservation.delivered{return Ok(decision);}
    let status=report::status(store,now)?;
    let sample=collector.collect(store,now);
    resources::record(store,&sample,now)?;
    let heading=if decision=="normal"{"🌅 <b>Daily operations digest</b>"}
        else{"🟠 <b>PROVISIONAL DIGEST</b>\n<i>Finalization did not complete before the reporting cutoff.</i>"};
    let text=format!("{heading}\n\n{}\n\n{}\n\n<b>New service day · {current}</b>\n{}",
        format::report(&daily),format::resources(&sample,&collector.trend(),&config.thresholds),short_status(&status));
    match api.send_message(&config.chat,&text,&json!({"disableNotification":false,"parseMode":"HTML"})){
        Ok(sent)=>store.mark_delivered(&key,sent["message_id"].as_i64().ok_or("missing message id")?)?,
        Err(error)=>{
            let (abandon,_,failure)=policy::classify(&error,u32::try_from(reservation.attempts)?);
            store.mark_failed(&key,&failure)?;
            if !abandon{return Err(error.name().into());}
        }
    }
    Ok(decision)
}
#[cfg(not(feature="production-candidate"))]
pub fn run(f:&Value)->Result<Value>{
    let mut store=super::state::connect_local()?;
    let api=BotApi::new(f["base"].as_str().ok_or("base")?,"fake-token",true).map_err(|_|"invalid local Telegram fixture")?;
    let mut collector=Collector::new("/nonexistent/telegram-fixture.sqlite".into(),None);
    let config=NotificationConfig{chat:"202".into(),report_version:"pilot-v1".into(),ready:240,target:300,blocked:390,
        ingestion_consecutive:3,spool_backlog_ms:300_000,
        thresholds:json!({"cpuRatio":0.9,"memoryRatio":0.85,"diskWarningRatio":0.15,"diskCriticalRatio":0.08})};
    let mut out=Vec::new();
    for a in f["actions"].as_array().ok_or("actions")?{
        let now=DateTime::parse_from_rfc3339(a["at"].as_str().ok_or("at")?)?.with_timezone(&Utc);
        let value=match a["op"].as_str(){
            Some("incidents")=>ingestion_incidents(&mut store,&api,&config,now).map(|_|Value::Null),
            Some("digest")=>digest_check(&mut store,&api,&mut collector,&config,now).map(|v|json!(v)),
            _=>return Err("unknown Telegram notification action".into())
        };
        out.push(match value{Ok(v)=>json!({"ok":v}),Err(e)=>json!({"error":e.to_string()})});
    }
    Ok(json!(out))
}
#[cfg(test)]
mod tests{
    use super::*;
    #[test]fn alert_eligibility_owns_only_telegram_delivery(){
        let now=DateTime::parse_from_rfc3339("2026-08-22T10:00:00Z").unwrap().with_timezone(&Utc);
        let c=NotificationConfig{chat:"202".into(),report_version:"pilot-v1".into(),ready:240,target:300,blocked:390,
            ingestion_consecutive:3,spool_backlog_ms:300_000,thresholds:Value::Null};
        for (key,n,at,expected) in [
            ("ingest.stale",100,"2026-08-22T09:00:00Z",false),
            ("ingest.repeated_failure",2,"2026-08-22T09:00:00Z",false),
            ("ingest.repeated_failure",3,"2026-08-22T09:00:00Z",true),
            ("spool.shedding",1,"2026-08-22T09:59:59Z",true),
            ("spool.growth",5,"2026-08-22T09:55:01Z",false),
            ("spool.growth",5,"2026-08-22T09:55:00Z",true),
            ("unknown",100,"2026-08-22T09:00:00Z",false)
        ]{
            assert_eq!(eligible(&json!({"incident_key":key,"occurrence_count":n,"opened_at":at}),&c,now),expected);
        }
    }
}
