mod evidence_reducer;
mod spool;
mod evidence_writer;
mod replay;
mod decoder;
mod matching;
mod normalizer;
mod persist;
mod payload_codec;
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

#[cfg(not(feature="production-candidate"))]
mod audit;
#[cfg(not(feature="production-candidate"))]
mod telegram;
mod archive_spool;
mod archive_producer;

use std::env;

fn main() -> Result<(),Box<dyn std::error::Error>> {
    let a:Vec<String>=env::args().collect();
    // Internal local-only child. Never inherits the parent's database or R2 environment.
    if a.len()==2&&a[1]=="archive-producer"&&env::var("ATODOTREN_ARCHIVE_CHILD").as_deref()==Ok("1"){
        return archive_producer::child_main();
    }
    if a.get(1).map(String::as_str)==Some("--version"){println!("atodotren-native {} ({})",env!("CARGO_PKG_VERSION"),if cfg!(feature="production-candidate"){"production-candidate"}else{"native-audit"});return Ok(());}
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
    #[cfg(not(feature="production-candidate"))]
    { audit::run(&a) }
    #[cfg(feature="production-candidate")]
    { Err("production runtime accepts only ingest, maintain, doctor, healthcheck, config-check and --version".into()) }
}
