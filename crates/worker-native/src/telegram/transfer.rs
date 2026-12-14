//! Transfer audit of Telegram's real read/report/notification paths.
use super::{monitor,notifications,report,report_core::{self,Result},resources::Collector,state,transport::BotApi};
use chrono::{DateTime,Utc};
use serde_json::{json,Value};
use std::io::{BufRead,Write};

fn sampled(input:&mut impl BufRead,label:&str)->Result<()>{
    let mut stderr=std::io::stderr().lock();
    writeln!(stderr,"{}",json!({"event":"telegram.transfer","label":label}))?;
    stderr.flush()?;
    let mut ack=String::new();
    if input.read_line(&mut ack)?==0||ack.trim()!="sampled"{return Err("missing transfer sample acknowledgement".into());}
    Ok(())
}
pub fn run(f:&Value)->Result<Value>{
    let mut store=state::connect_local()?;
    let now=DateTime::parse_from_rfc3339(f["now"].as_str().ok_or("now")?)?.with_timezone(&Utc);
    let date=report_core::report_date(f["date"].as_str(),now)?;
    let api=BotApi::new(f["base"].as_str().ok_or("base")?,"fake-token",true).map_err(|e|e.name())?;
    let mut collector=Collector::new("/nonexistent/telegram-transfer.sqlite".into(),None);
    collector.fixture_healthy=true;
    let config=notifications::NotificationConfig{chat:"202".into(),report_version:"pilot-v1".into(),ready:240,target:300,blocked:390,
        ingestion_consecutive:3,spool_backlog_ms:300_000,
        thresholds:json!({"cpuRatio":0.9,"memoryRatio":0.85,"diskWarningRatio":0.15,"diskCriticalRatio":0.08})};
    let monitor_config=monitor::Config{postgres_consecutive:3,stale_ms:120_000,cpu_ratio:0.9,cpu_duration_ms:900_000,
        memory_ratio:0.85,memory_duration_ms:600_000,disk_warning_ratio:0.15,disk_critical_ratio:0.08,static_age_days:8.0};
    let mut input=std::io::stdin().lock();
    match f["scenario"].as_str(){
        Some("telegram-idle")=>{
            let mut monitor=monitor::Monitor::default();
            for minute in 0..6{
                let at=now+chrono::Duration::minutes(minute);
                notifications::ingestion_incidents(&mut store,&api,&config,at)?;
                monitor.evaluate(&mut store,&api,&config.chat,&mut collector,&monitor_config,at)?;
                notifications::digest_check(&mut store,&api,&mut collector,&config,at)?;
                store.prune()?;
                sampled(&mut input,&format!("minute-{}",minute+1))?;
            }
            Ok(json!({"minutes":6}))
        },
        Some("telegram-reports")=>{
            let daily=report::daily(&mut store,&date,now)?;
            if daily["finalization"]["status"]!="verified"{return Err("expected finalized fixture".into());}
            sampled(&mut input,"daily-report")?;
            for (query,line,label) in [("C1",true,"line-report-and-lookup"),("Atocha",false,"station-report-and-lookup")]{
                let matches=report::candidates(&mut store,query,line)?;
                let id=matches[0]["id"].as_i64().ok_or("expected lookup match")?;
                if report::scope(&mut store,id,&date,now,line)?.is_null(){return Err("expected aggregate".into());}
                sampled(&mut input,label)?;
            }
            report::status(&mut store,now)?;
            sampled(&mut input,"status-report")?;
            report::pilot(&mut store,now)?;
            sampled(&mut input,"pilot-report")?;
            let decision=notifications::digest_check(&mut store,&api,&mut collector,&config,now)?;
            if decision!="normal"{return Err("expected normal digest".into());}
            sampled(&mut input,"daily-digest")?;
            notifications::digest_check(&mut store,&api,&mut collector,&config,now)?;
            sampled(&mut input,"already-delivered-digest-check")?;
            Ok(json!({"decision":decision}))
        },
        _=>Err("unknown Telegram transfer scenario".into())
    }
}
