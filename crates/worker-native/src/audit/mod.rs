//! Isolated regression and resource-audit CLI; not linked into the production executable.
use crate::{analytics,acquire,canonicalize,closure,committed_replay,db_connection,decoder,evidence_writer,incidents,maintenance,matching,normalizer,persist,poll_loop,replay,smtp,spool,static_index,stop_writer,worker_core};
mod archive;

use serde_json::Value;
use serde::Serialize;
fn rss_mib()->f64 {
    fs::read_to_string("/proc/self/status").ok().and_then(|s|s.lines().find(|l|l.starts_with("VmRSS:")).and_then(|l|l.split_whitespace().nth(1)).and_then(|x|x.parse::<f64>().ok())).unwrap_or(0.0)/1024.0
}
#[derive(Serialize)]
#[serde(rename_all="camelCase")]
struct TypedReport<T>{setup_ms:f64,work_ms:f64,rss_start_mib:f64,rss_end_mib:f64,result:T}
use std::{fs,time::Instant};

pub fn run(a:&[String]) -> Result<(),Box<dyn std::error::Error>> {
    if a.len()<4{return Err("usage: <audit-command> <fixture.json> <repeat> [spool-path] | maintain [--once]".into())}
    let setup=Instant::now();
    let fixture:Value=serde_json::from_slice(&fs::read(&a[2])?)?;
    let setup_ms=setup.elapsed().as_secs_f64()*1000.0;
    let repeat:usize=a[3].parse()?;
    let rss_start_mib=rss_mib();
    let started=Instant::now();
    let mut result=Value::Null;
    match a[1].as_str() {
        "normalize-stream"=>for _ in 0..repeat {result=normalizer::run_stream(&fixture,&a[2])?;std::hint::black_box(&result);},
        "normalize"=>for _ in 0..repeat {result=normalizer::run(&fixture,&a[2])?;std::hint::black_box(&result);},
        "match-full"=>for _ in 0..repeat {result=matching::run(&fixture)?;std::hint::black_box(&result);},
        "decode"=>for _ in 0..repeat {result=decoder::run(&fixture,&a[2])?;std::hint::black_box(&result);},
        "worker-core"|"worker-core-committed"=>{assert_eq!(repeat,1);result=worker_core::run(&fixture,&a[2],std::path::Path::new(&a[4]),a[1]=="worker-core-committed")?;},
        "static-index"=>{assert_eq!(repeat,1);result=static_index::run(&fixture)?;},
        "persist"=>{assert_eq!(repeat,1);result=persist::run(&fixture)?;},
        "committed-replay"=>{assert_eq!(repeat,1);result=committed_replay::run(&fixture,std::path::Path::new(&a[4]))?;},
        "db-tls"=>{assert_eq!(repeat,1);result=db_connection::run(&fixture)?;},
        "telegram-transport"=>{assert_eq!(repeat,1);result=crate::telegram::run(&fixture)?;},
        "telegram-format"=>{assert_eq!(repeat,1);result=crate::telegram::run_format(&fixture)?;},
        "telegram-commands"=>{assert_eq!(repeat,1);result=crate::telegram::commands::run(&fixture)?;},
        "telegram-notifications"=>{assert_eq!(repeat,1);result=crate::telegram::notifications::run(&fixture)?;},
        "telegram-monitor"=>{assert_eq!(repeat,1);result=crate::telegram::monitor::run(&fixture)?;},
        "telegram-service"=>{assert_eq!(repeat,1);result=crate::telegram::service::run(&fixture)?;},
        "telegram-transfer"=>{assert_eq!(repeat,1);result=crate::telegram::transfer::run(&fixture)?;},
        "telegram-report"=>{assert_eq!(repeat,1);result=crate::telegram::report::run(&fixture)?;},
        "telegram-state"=>{assert_eq!(repeat,1);result=crate::telegram::state::run(&fixture)?;},
        "telegram-policy"=>{assert_eq!(repeat,1);result=crate::telegram::run_policy(&fixture)?;},
        "smtp"=>{assert_eq!(repeat,1);result=smtp::run(&fixture)?;},
        "incidents"=>{assert_eq!(repeat,1);result=incidents::run(&fixture)?;},
        "maintenance-schedule"=>{assert_eq!(repeat,1);result=maintenance::run_schedule(&fixture)?;},
        "maintenance"=>{assert_eq!(repeat,1);result=maintenance::run(&fixture)?;},
        "analytics"=>{assert_eq!(repeat,1);result=analytics::run(&fixture)?;},
        "canonicalize"=>{assert_eq!(repeat,1);result=canonicalize::run(&fixture)?;},
        "poll-loop"=>{assert_eq!(repeat,1);result=poll_loop::run(&fixture,std::path::Path::new(&a[4]))?;},
        "archive-spool"=>{assert_eq!(repeat,1);result=archive::run(&fixture,std::path::Path::new(&a[4]))?;},
        "acquire-attempts"=>{assert_eq!(repeat,1);result=acquire::run_attempts(&fixture)?;},
        "acquire"=>{assert_eq!(repeat,1);result=acquire::run(&fixture)?;},
        "close-journeys"=>{assert_eq!(repeat,1);result=closure::run(&fixture)?;},
        "canonical-stops"=>{assert_eq!(repeat,1);result=stop_writer::run(&fixture)?;},
        "replay-checkpoint"=>{assert_eq!(repeat,1);result=replay::run_checkpoint(&fixture)?;},
        "replay"=>{assert_eq!(repeat,1);result=replay::run(&fixture)?;},
        "evidence"=>{assert_eq!(repeat,1);result=evidence_writer::run(&fixture)?;},
        "spool"=>{assert_eq!(repeat,1);result=spool::run(&fixture,std::path::Path::new(&a[4]))?;},
        _=>panic!("unknown phase"),
    }
    let elapsed=started.elapsed().as_secs_f64()*1000.0;
    let report=TypedReport{setup_ms,work_ms:elapsed,rss_start_mib,rss_end_mib:rss_mib(),result};
    serde_json::to_writer(std::io::stdout().lock(),&report)?;
    Ok(())
}
