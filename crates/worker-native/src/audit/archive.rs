//! Local fixture driver; never connects to a DB, source or object store.
use crate::archive_spool::{ArchiveSpool,Options,Event};
use chrono::{DateTime,Utc};
use serde_json::{Value,json};
use std::{path::Path,time::{Duration,SystemTime}};
pub fn run(f:&Value,path:&Path)->Result<Value,Box<dyn std::error::Error>>{
    if std::env::var("ATODOTREN_ARCHIVE_AUDIT").as_deref()!=Ok("true"){
        return Err("explicit archive audit flag required".into())
    }
    let mut spool=ArchiveSpool::open(Options{path:path.to_owned(),
        max_bytes:f["maxBytes"].as_u64().ok_or("maxBytes")?,
        min_free_bytes:f["minFreeBytes"].as_u64().ok_or("minFreeBytes")?})?;
    let mut results=vec![];
    for cmd in f["commands"].as_array().ok_or("commands")?{
        match cmd["op"].as_str().ok_or("op")?{
            "capture"=>{
                let body=cmd.get("body").map(|v|serde_json::from_value::<Vec<u8>>(v.clone())).transpose()?;
                let e=Event{kind:cmd["kind"].as_str().ok_or("kind")?,url:cmd["url"].as_str().ok_or("url")?,
                    observed_at:DateTime::parse_from_rfc3339(cmd["observedAt"].as_str().ok_or("observedAt")?)?.with_timezone(&Utc),
                    attempt:cmd["attempt"].as_u64().ok_or("attempt")?.try_into()?,
                    status:cmd["httpStatus"].as_u64().map(u16::try_from).transpose()?,
                    error:cmd["error"].as_str(),body:body.as_deref()};
                match spool.capture(e){
                    Ok(id)=>{if cmd["expectError"]==true{return Err("capture unexpectedly succeeded".into())}results.push(json!({"id":id}));},
                    Err(e)=>{if cmd["expectError"]!=true{return Err(e)}results.push(json!({"error":e.to_string()}));}
                }
            },
            "recover"=>{
                let ms=cmd["futureMs"].as_u64().unwrap_or(0);
                if ms>180_000{return Err("fixture recovery advance exceeds bound".into())}
                results.push(json!(spool.recover(SystemTime::now()+Duration::from_millis(ms))?));
            },
            "reject"=>{spool.rejection(cmd["atMs"].as_i64().ok_or("atMs")?)?;results.push(Value::Null);},
            "status"=>{spool.producer_status(cmd["startedAtMs"].as_i64().ok_or("startedAtMs")?,&cmd["intervals"],&cmd["committed"])?;results.push(Value::Null);},
            _=>return Err("unknown archive command".into()),
        }
    }
    Ok(json!(results))
}
