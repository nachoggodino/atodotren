mod transport;
mod policy;
pub mod state;
mod report_core;
pub mod report;
mod format;
mod resources;
pub mod notifications;
pub mod monitor;
pub mod service;
pub mod commands;
#[cfg(not(feature="production-candidate"))]
use serde_json::{Value,json};
#[cfg(not(feature="production-candidate"))]
use transport::{BotApi,Failure};

#[cfg(not(feature="production-candidate"))]
pub fn run(f:&Value)->Result<Value,Box<dyn std::error::Error>> {
    // Audit-only entrypoint. Even an altered fixture cannot contact a real bot.
    let api=BotApi::new(f["base"].as_str().ok_or("missing fixture base")?,"fake-token",true)
        .map_err(|_|"invalid local Telegram fixture")?;
    let actions=f["actions"].as_array().ok_or("missing actions")?;
    if actions.len()>10000{return Err("too many fixture actions".into());}
    let mut out=Vec::with_capacity(actions.len());
    for a in actions {
        let chat=a["chatId"].as_str().unwrap_or("202");
        let result=match a["op"].as_str(){
            Some("startup")=>api.assert_long_polling_available().and_then(|_|api.register_commands(chat)).map(|_|Value::Null),
            Some("poll")=>api.get_updates(a["offset"].as_i64().ok_or("offset")?,a["timeout"].as_u64().ok_or("timeout")?),
            Some("send")=>api.send_message(chat,a["text"].as_str().ok_or("text")?,&a["options"]),
            Some("callback")=>api.answer_callback_query(a["id"].as_str().ok_or("callback")?).map(|_|Value::Null),
            _=>return Err("unknown Telegram fixture action".into())
        };
        out.push(match result{Ok(value)=>json!({"ok":value}),Err(error)=>json!({"error":error.audit_value()})});
    }
    Ok(json!(out))
}
// Keep policy reachable by the audit as well as native unit tests; this is the
// future daemon's policy, not a second production service.
#[cfg(not(feature="production-candidate"))]
pub fn run_policy(f:&Value)->Result<Value,Box<dyn std::error::Error>> {
    let mut backoff=policy::PollBackoff::default();
    let mut out=Vec::new();
    for a in f["actions"].as_array().ok_or("actions")? {
        let error=if let Some(status)=a["status"].as_u64(){
            Failure::Api{status:u16::try_from(status)?,error_code:None,retry_after:a["retryAfterSeconds"].as_u64()}
        }else if a["range"]==true{Failure::Range}else{Failure::Network};
        let attempts=u32::try_from(a["attempts"].as_u64().unwrap_or(1))?;
        let value=match a["op"].as_str(){
            Some("classify")=>{let(abandon,delay_ms,failure_class)=policy::classify(&error,attempts);json!({"abandon":abandon,"delayMs":delay_ms,"failureClass":failure_class})},
            Some("pollFailure")=>json!(backoff.failure(&error,a["jitter"].as_f64().unwrap_or(0.0))),
            Some("pollSuccess")=>json!(backoff.success()),
            Some("authorized")=>json!(policy::authorized(&a["update"],a["user"].as_str().ok_or("user")?,a["chat"].as_str().ok_or("chat")?)),
            Some("digest")=>{let at=chrono::DateTime::parse_from_rfc3339(a["at"].as_str().ok_or("at")?)?.with_timezone(&chrono::Utc);json!(policy::digest(at,a["finalized"]==true,240,300,390))},
            _=>return Err("unknown policy action".into())
        };
        out.push(value);
    }
    Ok(json!(out))
}

#[cfg(not(feature="production-candidate"))]
pub fn run_format(f:&Value)->Result<Value,Box<dyn std::error::Error>>{
    let mut out=Vec::new();
    for a in f["actions"].as_array().ok_or("actions")?{
        let result=match a["op"].as_str(){
            Some("report")=>format::report(&a["report"]),
            Some("resources")=>format::resources(&a["sample"],&a["trend"],&a["thresholds"]),
            Some("incident")=>format::incident(&a["incident"]),
            Some("help")=>format::help().to_owned(),
            _=>return Err("unknown Telegram format action".into())
        };
        out.push(result);
    }
    Ok(json!(out))
}

#[cfg(not(feature="production-candidate"))]
pub mod transfer;
