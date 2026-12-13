mod pipeline;
mod reduce;
mod reduce_typed;
mod durable;
mod spool;
mod evidence_writer;
mod replay;
mod decoder;
mod matching;
mod normalizer;
mod persist;
mod static_index;
mod worker_core;
mod stop_writer;
mod committed_replay;
mod closure;
mod acquire;
mod poll_loop;
mod canonicalize;
mod analytics;
mod maintenance;
mod db_connection;
mod shutdown;
mod incidents;
mod smtp;
mod doctor;
mod runtime_profile;
mod health;

use serde_json::Value;
use serde::Serialize;
fn rss_mib()->f64 {
    fs::read_to_string("/proc/self/status").ok().and_then(|s|s.lines().find(|l|l.starts_with("VmRSS:")).and_then(|l|l.split_whitespace().nth(1)).and_then(|x|x.parse::<f64>().ok())).unwrap_or(0.0)/1024.0
}
#[derive(Serialize)]
#[serde(rename_all="camelCase")]
struct TypedReport<T>{setup_ms:f64,work_ms:f64,rss_start_mib:f64,rss_end_mib:f64,result:T}
use std::{env,fs,time::Instant};

fn main() -> Result<(),Box<dyn std::error::Error>> {
    let a:Vec<String>=env::args().collect();
    if a.get(1).map(String::as_str)==Some("--version"){println!("atodotren-native {} (experimental)",env!("CARGO_PKG_VERSION"));return Ok(());}
    if a.get(1).map(String::as_str)==Some("doctor"){
        if a.len()!=2{return Err("usage: doctor".into())}
        serde_json::to_writer(std::io::stdout().lock(),&doctor::serve()?)?;return Ok(());
    }
    if a.get(1).map(String::as_str)==Some("healthcheck"){
        let result=match a.as_slice(){[_,_,service]=>health::check(service)?,_=>return Err("usage: healthcheck ingest|maintain".into())};
        serde_json::to_writer(std::io::stdout().lock(),&result)?;return Ok(());
    }
    if a.get(1).map(String::as_str)==Some("config-check"){
        let result=match a.as_slice(){[_,_,service] if service=="ingest"=>poll_loop::serve(false,true)?,[_,_,service] if service=="maintain"=>maintenance::serve(false,true)?,_=>return Err("usage: config-check ingest|maintain".into())};
        serde_json::to_writer(std::io::stdout().lock(),&result)?;return Ok(());
    }
    if matches!(a.get(1).map(String::as_str),Some("maintain"|"ingest")){
        let once=match a.as_slice(){[_,_]=>false,[_,_,flag] if flag=="--once"=>true,_=>return Err("usage: ingest|maintain [--once]".into())};
        let result=if a[1]=="ingest"{poll_loop::serve(once,false)?}else{maintenance::serve(once,false)?};
        serde_json::to_writer(std::io::stdout().lock(),&result)?;
        return Ok(());
    }
    if a.len()<4{return Err("usage: <lab-command> <fixture.json> <repeat> [spool-path] | maintain [--once]".into())}
    let setup=Instant::now();
    if a[1]=="reduce-typed" {
        let f:reduce_typed::Fixture=serde_json::from_slice(&fs::read(&a[2])?)?;
        let setup_ms=setup.elapsed().as_secs_f64()*1000.0;
        let repeat:usize=a[3].parse()?;
        let rss_start_mib=rss_mib();
        let started=Instant::now();
        let mut result=Vec::new();
        for _ in 0..repeat {result=reduce_typed::run(&f);std::hint::black_box(&result);}
        let report=TypedReport{setup_ms,work_ms:started.elapsed().as_secs_f64()*1000.0,rss_start_mib,rss_end_mib:rss_mib(),result};
        serde_json::to_writer(std::io::stdout().lock(),&report)?;
        return Ok(());
    }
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
        "pipeline"=>for _ in 0..repeat {result=pipeline::run(&fixture,&a[2])?; std::hint::black_box(&result);},
        "reduce"=>for _ in 0..repeat {result=reduce::run(&fixture); std::hint::black_box(&result);},
        "worker-core"|"worker-core-committed"=>{assert_eq!(repeat,1);result=worker_core::run(&fixture,&a[2],std::path::Path::new(&a[4]),a[1]=="worker-core-committed")?;},
        "static-index"=>{assert_eq!(repeat,1);result=static_index::run(&fixture)?;},
        "persist"=>{assert_eq!(repeat,1);result=persist::run(&fixture)?;},
        "committed-replay"=>{assert_eq!(repeat,1);result=committed_replay::run(&fixture,std::path::Path::new(&a[4]))?;},
        "db-tls"=>{assert_eq!(repeat,1);result=db_connection::run(&fixture)?;},
        "smtp"=>{assert_eq!(repeat,1);result=smtp::run(&fixture)?;},
        "incidents"=>{assert_eq!(repeat,1);result=incidents::run(&fixture)?;},
        "maintenance-schedule"=>{assert_eq!(repeat,1);result=maintenance::run_schedule(&fixture)?;},
        "maintenance"=>{assert_eq!(repeat,1);result=maintenance::run(&fixture)?;},
        "analytics"=>{assert_eq!(repeat,1);result=analytics::run(&fixture)?;},
        "canonicalize"=>{assert_eq!(repeat,1);result=canonicalize::run(&fixture)?;},
        "poll-loop"=>{assert_eq!(repeat,1);result=poll_loop::run(&fixture,std::path::Path::new(&a[4]))?;},
        "acquire"=>{assert_eq!(repeat,1);result=acquire::run(&fixture)?;},
        "close-journeys"=>{assert_eq!(repeat,1);result=closure::run(&fixture)?;},
        "canonical-stops"=>{assert_eq!(repeat,1);result=stop_writer::run(&fixture)?;},
        "replay-checkpoint"=>{assert_eq!(repeat,1);result=replay::run_checkpoint(&fixture)?;},
        "replay"=>{assert_eq!(repeat,1);result=replay::run(&fixture)?;},
        "evidence"=>{assert_eq!(repeat,1);result=evidence_writer::run(&fixture)?;},
        "spool"=>{assert_eq!(repeat,1);result=spool::run(&fixture,std::path::Path::new(&a[4]))?;},
        "durable"=>{assert_eq!(repeat,1);result=durable::run(&fixture,&a[4])?;},
        _=>panic!("unknown phase"),
    }
    let elapsed=started.elapsed().as_secs_f64()*1000.0;
    let report=TypedReport{setup_ms,work_ms:elapsed,rss_start_mib,rss_end_mib:rss_mib(),result};
    serde_json::to_writer(std::io::stdout().lock(),&report)?;
    Ok(())
}
