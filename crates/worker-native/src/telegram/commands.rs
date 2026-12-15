//! Telegram command and callback orchestration, separate from delivery.
use super::{format,report,report_core::{self,Result,scalar},resources::{self,Collector},state::{Store,CallbackTarget}};
use chrono::{Utc,DateTime};
use serde_json::{Value,json};
#[cfg(not(feature="production-candidate"))]
use std::path::PathBuf;

fn html(text:String)->Result<Value>{
    if text.encode_utf16().count()>4000{return Err("Formatted Telegram response exceeds the bounded service limit".into());}
    Ok(json!({"text":text,"parseMode":"HTML"}))
}
fn formatted(report:Value,chart:bool)->Result<Value>{
    let mut response=html(format::report(&report))?;
    if chart{response["chart"]=report["chart"].clone();}
    Ok(response)
}
fn exact(candidates:&[Value])->Option<&Value>{
    if candidates.len()==1||(candidates.len()>1&&candidates[0]["score"]==100&&candidates[1]["score"]!=100){candidates.first()}else{None}
}
fn candidate_response(store:&mut Store,kind:&str,candidates:&[Value],date:Option<&str>,action:&str)->Result<Value>{
    if candidates.is_empty(){return html(format!("⚪ No matching {kind} was found."));}
    let mut buttons=Vec::new();
    for candidate in candidates.iter().take(5){
        let callback_id=store.create_callback(&CallbackTarget{
            action:action.into(),kind:kind.into(),entity_id:scalar(&candidate["id"]),report_date:date.map(str::to_owned)
        })?;
        let label=match candidate["code"].as_str(){Some(code)=>format!("{} · {}",format::compact_code(code),scalar(&candidate["label"])),None=>scalar(&candidate["label"])};
        buttons.push(json!([{"text":label,"callback_data":format!("r:{callback_id}")}]));
    }
    let text=if action=="trains"{"🔎 <b>Several lines match.</b> Select one:".into()}
        else{format!("🔎 <b>Several {kind}s match.</b> Select one:")};
    let mut response=html(text)?;response["buttons"]=json!(buttons);Ok(response)
}
fn trains_response(store:&mut Store,line_id:i64,requested:&str,now:DateTime<Utc>)->Result<Value>{
    let result=report::trains(store,line_id,now)?;
    if result.is_null(){return html(format!("⚪ Unknown line <b>{}</b>.",format::escape(requested)));}
    let trains=result["trains"].as_array().ok_or("trains report missing list")?;
    if trains.is_empty(){
        return html(format!("⚪ No fresh trains are available for <b>{}</b>. Realtime ingestion may be stale or Renfe may not be reporting vehicles.",
            format::escape(&format::compact_code(result["line"]["code"].as_str().unwrap_or("")))));
    }
    let mut buttons=Vec::new();
    for train in trains.iter().take(10){
        let callback_id=store.create_callback(&CallbackTarget{action:"report".into(),kind:"train".into(),
            entity_id:scalar(&train["trainId"]),report_date:None})?;
        buttons.push(json!([{"text":format!("{} · {}",scalar(&train["trainId"]),train["station"].as_str().unwrap_or("station n/a")),
            "callback_data":format!("r:{callback_id}")}]));
    }
    let mut response=formatted(result,false)?;
    response["buttons"]=json!(buttons);
    Ok(response)
}
pub fn execute(store:&mut Store,collector:&mut Collector,thresholds:&Value,command:&Value,now:DateTime<Utc>)->Result<Value>{
    match command["name"].as_str(){
        Some("help")=>html(format::help().into()),
        Some("status")=>formatted(report::status(store,now)?,false),
        Some("incidents")=>formatted(report::incidents(store,now)?,false),
        Some("pilot")=>formatted(report::pilot(store,now)?,false),
        Some("resources")=>{
            let sample=collector.collect(store,now);
            resources::record(store,&sample,now)?;
            html(format::resources(&sample,&collector.trend(),thresholds))
        },
        Some("daily")=>{
            let date=report_core::report_date(command["date"].as_str(),now)?;
            let daily=report::daily(store,&date,now)?;
            let status=report::status(store,now)?;
            let open=status["openIncidents"].as_f64().unwrap_or(0.0);
            let monitors=status["openMonitorEpisodes"].as_array().map(Vec::len).unwrap_or(0);
            let health=&status["ingestion"];
            let brief=if health.is_null(){"⚪ Ingestion health unavailable".into()}else{
                format!("Latest durable cycle: <b>{}</b> · spool <b>{} pending</b>",format::format_instant(&health["last_durable_cycle_at"]),format::escape(&scalar(&health["spool_pending_count"])))
            };
            let mut response=html(format!("{}\n\n<b>Technical</b>\n{} Ingestion incidents: <b>{}</b> · bot monitors: <b>{monitors}</b>\n{brief}",
                format::report(&daily),if open==0.0{"🟢"}else{"🔴"},scalar(&status["openIncidents"])))?;
            response["chart"]=daily["chart"].clone();Ok(response)
        },
        Some("train")=>formatted(report::train(store,command["trainId"].as_str().ok_or("train id")?,now)?,false),
        Some(kind@("line"|"station"|"trains"))=>{
            let input=command["query"].as_str().ok_or("query")?;
            let line=kind!="station";let date=command["date"].as_str();
            let candidates=report::candidates(store,input,line)?;
            let candidates=candidates.as_array().ok_or("candidates")?;
            let Some(selected)=exact(candidates) else{return candidate_response(store,if line{"line"}else{"station"},candidates,date,if kind=="trains"{"trains"}else{"report"})};
            let id=selected["id"].as_i64().ok_or("entity id")?;
            if kind=="trains"{return trains_response(store,id,input,now);}
            let date=report_core::report_date(date,now)?;
            let result=report::scope(store,id,&date,now,line)?;
            if result.is_null(){html(format!("⚪ No aggregate data is available for <b>{}</b> on that service date.",format::escape(&scalar(&selected["label"]))))}
            else{formatted(result,true)}
        },
        _=>Err("Unknown Telegram command".into())
    }
}
pub fn callback(store:&mut Store,data:&str,now:DateTime<Utc>)->Result<Value>{
    let Some(id)=data.strip_prefix("r:") else{return html("⚪ This selection is invalid or expired.".into())};
    if !(8..=48).contains(&id.len())||!id.bytes().all(|b|b.is_ascii_alphanumeric()||b==b'_'||b==b'-'){
        return html("⚪ This selection is invalid or expired.".into());
    }
    let Some(target)=store.read_callback(id)? else{return html("⚪ This selection has expired. Run the command again.".into())};
    if target.kind=="train"{return formatted(report::train(store,&target.entity_id,now)?,false);}
    let id=match target.entity_id.parse::<i64>(){Ok(n) if (1..=9_007_199_254_740_991).contains(&n)=>n,_=>return html("⚪ This selection is invalid.".into())};
    if target.kind=="line"&&target.action=="trains"{return trains_response(store,id,&format!("line {id}"),now);}
    let date=report_core::report_date(target.report_date.as_deref(),now)?;
    let line=target.kind=="line";
    let result=report::scope(store,id,&date,now,line)?;
    if result.is_null(){html(format!("⚪ No aggregate data is available for that {}/date.",if line{"line"}else{"station"}))}
    else{formatted(result,true)}
}
#[cfg(not(feature="production-candidate"))]
pub fn run(f:&Value)->Result<Value>{
    let mut store=super::state::connect_local()?;
    let now=DateTime::parse_from_rfc3339(f["now"].as_str().ok_or("now")?)?.with_timezone(&Utc);
    // Fixture path is local; no host metrics are enabled by this entrypoint.
    let mut collector=Collector::new(PathBuf::from(f["spool"].as_str().unwrap_or("/nonexistent/telegram-fixture.sqlite")),None);
    let thresholds=json!({"cpuRatio":0.9,"memoryRatio":0.85,"diskWarningRatio":0.15,"diskCriticalRatio":0.08});
    let mut out=Vec::new();
    for a in f["actions"].as_array().ok_or("actions")?{
        let response=match a["op"].as_str(){
            Some("command")=>report_core::parse_command(a["text"].as_str().ok_or("text")?,now).and_then(|c|execute(&mut store,&mut collector,&thresholds,&c,now)),
            Some("callback")=>callback(&mut store,a["data"].as_str().ok_or("callback data")?,now),
            Some("collect")=>{let sample=collector.collect(&mut store,now);resources::record(&mut store,&sample,now)?;Ok(json!({"sample":sample,"trend":collector.trend()}))},
            _=>return Err("unknown Telegram command fixture action".into())
        };
        out.push(match response{Ok(v)=>json!({"ok":v}),Err(e)=>json!({"error":e.to_string()})});
    }
    Ok(json!(out))
}
