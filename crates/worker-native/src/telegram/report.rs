//! Native Telegram report reader. PostgreSQL reporting views own the data semantics.
use super::{report_core::*,state::Store};
use chrono::{DateTime,Utc};
use serde_json::{Value,json};
use postgres::types::ToSql;

fn rows(store:&mut Store,sql:&'static str,params:&[&(dyn ToSql+Sync)])->Result<Vec<Value>>{
    store.report_rows(sql,params)
}
fn first(mut rows:Vec<Value>)->Value{if rows.is_empty(){Value::Null}else{rows.remove(0)}}
fn merge(report:&mut Value,fields:Value){report.as_object_mut().unwrap().extend(fields.as_object().unwrap().clone());}
pub(super) fn candidates(store:&mut Store,input:&str,line:bool)->Result<Value>{
    let query=normalized(input);
    if !(1..=80).contains(&query.len()){return Err("Lookup must contain 1 through 80 normalized characters".into());}
    let compact_query=compact(input);
    let found=if line{
        rows(store,"SELECT row_to_json(r)::text FROM (SELECT line_id,public_code,name_es,aliases,normalized_slug FROM operations.report_line_lookup WHERE normalized_search LIKE '%'||$1||'%' OR replace(normalized_search,' ','') LIKE '%'||$2||'%' ORDER BY display_order,name_es LIMIT 20) r",&[&query,&compact_query])?
    }else{
        rows(store,"SELECT row_to_json(r)::text FROM (SELECT station_id,public_id,name_es,aliases,normalized_slug FROM operations.report_station_lookup WHERE normalized_search LIKE '%'||$1||'%' ORDER BY name_es LIMIT 20) r",&[&query])?
    };
    let id=if line{"line_id"}else{"station_id"};let code=if line{"public_code"}else{"public_id"};
    let mut result:Vec<_>=found.iter().map(|r|{
        let aliases:Vec<String>=r["aliases"].as_array().into_iter().flatten().map(scalar).collect();
        let mut values=vec![scalar(&r[code]),scalar(&r["name_es"]),scalar(&r["normalized_slug"])];
        values.extend(aliases.iter().cloned());
        let mut rank=score(&query,&values);
        if line{rank=rank.max(score(&compact_query,&values.iter().map(|s|compact(s)).collect::<Vec<_>>()));}
        json!({"id":r[id],"label":r["name_es"],"code":r[code],"aliases":aliases,"score":rank})
    }).collect();
    result.sort_by(|a,b|num(&b["score"]).total_cmp(&num(&a["score"]))
        .then_with(||normalized(a["label"].as_str().unwrap_or("")).cmp(&normalized(b["label"].as_str().unwrap_or(""))))
        .then_with(||a["label"].as_str().cmp(&b["label"].as_str())));
    result.truncate(5);
    Ok(json!(result))
}
fn chart(rows:&[Value],title:&str,hourly:bool)->Value{
    let points:Vec<_>=rows.iter().map(|r|{
        let sample=num(&r["valid_delay_observations"]);
        let x=if hourly{format!("{:02}:00",num(&r["scheduled_hour"]) as i64)}else{date_text(&r["service_date"])};
        json!({"x":x,"y":rate(num(&r["signed_delay_sum"]),sample),"sampleSize":sample})
    }).collect();
    json!({"kind":"line","title":title,"xLabel":if hourly{"Madrid scheduled hour"}else{"Service date"},
        "yLabel":if hourly{"Average delay seconds"}else{"Seconds"},"points":points})
}
pub(super) fn daily(store:&mut Store,date:&str,now:DateTime<Utc>)->Result<Value>{
    let summary=first(rows(store,"SELECT row_to_json(r)::text FROM (SELECT * FROM operations.report_daily_summary WHERE service_date=$1::text::date) r",&[&date])?);
    let trend=rows(store,"SELECT row_to_json(r)::text FROM (SELECT * FROM operations.report_daily_summary WHERE service_date BETWEEN $1::text::date-6 AND $1::text::date ORDER BY service_date) r",&[&date])?;
    let line=first(rows(store,"SELECT row_to_json(r)::text FROM (SELECT * FROM operations.report_line_summary WHERE service_date=$1::text::date AND valid_delay_observations>=100 ORDER BY punctual_count::numeric/NULLIF(valid_delay_observations,0),valid_delay_observations DESC,line_id LIMIT 1) r",&[&date])?);
    let station=first(rows(store,"SELECT row_to_json(r)::text FROM (SELECT * FROM operations.report_station_summary WHERE service_date=$1::text::date AND valid_delay_observations>=30 ORDER BY punctual_count::numeric/NULLIF(valid_delay_observations,0),valid_delay_observations DESC,station_id LIMIT 1) r",&[&date])?);
    let f=first(rows(store,"SELECT row_to_json(r)::text FROM (SELECT service_date,aggregate_algorithm_version,status,finalized_at FROM operations.report_finalization WHERE service_date=$1::text::date ORDER BY finalized_at DESC LIMIT 1) r",&[&date])?);
    let rank=|r:&Value,line:bool|if r.is_null(){Value::Null}else{
        let mut value=json!({"id":r[if line{"line_id"}else{"station_id"}],"name":r["name_es"],"punctuality":metrics(r)["punctuality"],"sampleSize":num(&r["valid_delay_observations"])});
        if line{value["code"]=json!(r["public_code"].as_str().unwrap_or(""));}
        value
    };
    let mut result=base(now,"daily","daily_aggregate",AGGREGATE_PRECISION);
    merge(&mut result,json!({"serviceDate":date,"metrics":metrics(&summary),"worstLine":rank(&line,true),"worstStation":rank(&station,false),
        "finalization":{"status":f["status"].as_str().unwrap_or("unfinalized"),"finalizedAt":instant(&f["finalized_at"]),"algorithmVersion":f["aggregate_algorithm_version"]},
        "chart":chart(&trend,"Seven-day average arrival delay",false)}));
    Ok(result)
}
pub(super) fn scope(store:&mut Store,id:i64,date:&str,now:DateTime<Utc>,line:bool)->Result<Value>{
    if !(1..=9_007_199_254_740_991).contains(&id){return Err("Invalid positive entity id".into());}
    let (summary_sql,hourly_sql)=if line{
        ("SELECT row_to_json(r)::text FROM (SELECT * FROM operations.report_line_summary WHERE service_date=$1::text::date AND line_id=$2::bigint) r",
         "SELECT row_to_json(r)::text FROM (SELECT * FROM operations.report_line_hour WHERE service_date=$1::text::date AND line_id=$2::bigint ORDER BY scheduled_hour LIMIT 24) r")
    }else{
        ("SELECT row_to_json(r)::text FROM (SELECT * FROM operations.report_station_summary WHERE service_date=$1::text::date AND station_id=$2::bigint) r",
         "SELECT row_to_json(r)::text FROM (SELECT * FROM operations.report_station_hour WHERE service_date=$1::text::date AND station_id=$2::bigint ORDER BY scheduled_hour LIMIT 24) r")
    };
    let summary=first(rows(store,summary_sql,&[&date,&id])?);
    if summary.is_null(){return Ok(Value::Null);}
    let hourly=rows(store,hourly_sql,&[&date,&id])?;
    let kind=if line{"line"}else{"station"};
    let name=summary["name_es"].as_str().unwrap_or("");
    let mut result=base(now,kind,"daily_aggregate",AGGREGATE_PRECISION);
    let mut entity=json!({"id":id,"name":name});
    if line{entity["code"]=json!(summary["public_code"].as_str().unwrap_or(""));}
    else{entity["publicId"]=json!(summary["public_id"].as_str().unwrap_or(""));}
    result[kind]=entity;result["serviceDate"]=json!(date);result["metrics"]=metrics(&summary);
    result["chart"]=chart(&hourly,&format!("Hourly delay — {}",if line{summary["public_code"].as_str().unwrap_or(name)}else{name}),true);
    Ok(result)
}
pub(super) fn status(store:&mut Store,now:DateTime<Utc>)->Result<Value>{
    let ingestion=first(rows(store,"SELECT row_to_json(r)::text FROM (SELECT * FROM operations.report_ingest_health LIMIT 1) r",&[])?);
    let canonical=first(rows(store,"SELECT row_to_json(r)::text FROM (SELECT * FROM operations.report_canonical_health LIMIT 1) r",&[])?);
    let finalization=first(rows(store,"SELECT row_to_json(r)::text FROM (SELECT * FROM operations.report_finalization ORDER BY service_date DESC,finalized_at DESC LIMIT 1) r",&[])?);
    let feed=first(rows(store,"SELECT row_to_json(r)::text FROM (SELECT * FROM operations.report_static_age ORDER BY network_id LIMIT 1) r",&[])?);
    let incidents=first(rows(store,"SELECT row_to_json(r)::text FROM (SELECT count(*)::int AS count FROM operations.report_incident_episode WHERE is_open) r",&[])?);
    let monitors=rows(store,"SELECT row_to_json(r)::text FROM (SELECT monitor_key,opened_at,last_observed_at,consecutive_count FROM operations.telegram_monitor_episode WHERE is_open ORDER BY opened_at LIMIT 20) r",&[])?;
    let mut result=base(now,"status","operational_views","operational snapshot");
    merge(&mut result,json!({"ingestion":ingestion,"canonical":canonical,"latestFinalization":finalization,"staticFeed":feed,"openIncidents":num(&incidents["count"]),"openMonitorEpisodes":monitors}));
    Ok(result)
}
pub(super) fn incidents(store:&mut Store,now:DateTime<Utc>)->Result<Value>{
    let records=rows(store,"SELECT row_to_json(r)::text FROM (SELECT * FROM operations.report_incident_episode WHERE is_open OR recovered_at>=clock_timestamp()-interval '48 hours' ORDER BY is_open DESC,last_observed_at DESC LIMIT 20) r",&[])?;
    let mut result=base(now,"incidents","ingestion_incident_facts","episode facts");
    result["incidents"]=json!(records);Ok(result)
}
pub(super) fn trains(store:&mut Store,id:i64,now:DateTime<Utc>)->Result<Value>{
    if !(1..=9_007_199_254_740_991).contains(&id){return Err("Invalid positive line id".into());}
    let line=first(rows(store,"SELECT row_to_json(r)::text FROM (SELECT line_id,public_code,name_es FROM operations.report_line_lookup WHERE line_id=$1::bigint LIMIT 1) r",&[&id])?);
    if line.is_null(){return Ok(Value::Null);}
    let health=first(rows(store,"SELECT row_to_json(r)::text FROM (SELECT health.last_durable_cycle_at,EXISTS(SELECT 1 FROM operations.report_incident_episode WHERE incident_key='ingest.stale' AND is_open) AS ingest_stale FROM operations.report_ingest_health health LIMIT 1) r",&[])?);
    let records=if !health["last_durable_cycle_at"].is_null()&&health["ingest_stale"]!=true{
        rows(store,"SELECT row_to_json(r)::text FROM (SELECT * FROM operations.report_vehicle_live WHERE line_id=$1::bigint AND captured_at>=clock_timestamp()-interval '30 minutes' ORDER BY captured_at DESC LIMIT 20) r",&[&id])?
    }else{Vec::new()};
    let mapped:Vec<_>=records.iter().map(|r|{
        let train_id=if r["journey_id"].is_null()||r["service_date"].is_null(){format!("live:{}",scalar(&r["state_key"]))}
        else{format!("{}:{}",date_text(&r["service_date"]),scalar(&r["journey_id"]))};
        json!({"trainId":train_id,"sourceTripId":scalar(&r["source_trip_id"]),"vehicleId":r["vehicle_id"],
            "capturedAt":instant(&r["captured_at"]).unwrap_or_default(),"station":r["current_station_name_es"],
            "status":scalar(&r["current_status"]),"delaySeconds":nullable_num(&r["latest_stop_delay"])})
    }).collect();
    let mut result=base(now,"trains","live_vehicle_state","latest canonicalized live state");
    merge(&mut result,json!({"line":{"id":id,"name":line["name_es"],"code":line["public_code"]},"trains":mapped}));
    Ok(result)
}
pub(super) fn train(store:&mut Store,id:&str,now:DateTime<Utc>)->Result<Value>{
    let record=if let Some(key)=id.strip_prefix("live:"){
        if id.encode_utf16().count()>110{return Err("Train id must be the bounded id returned by /trains".into());}
        first(rows(store,"SELECT row_to_json(r)::text FROM (SELECT * FROM operations.report_vehicle_live WHERE state_key=$1 LIMIT 1) r",&[&key])?)
    }else if let Some((date,key))=id.split_once(':'){
        if key.is_empty()||key.len()>18||!key.bytes().all(|b|b.is_ascii_digit()){return Err("Train id must be the bounded id returned by /trains".into());}
        let parsed=report_date(Some(date),now)?;
        if parsed!=date{return Err("Train id must contain an ISO date".into());}
        let journey_id:i64=key.parse()?;
        first(rows(store,"SELECT row_to_json(r)::text FROM (SELECT * FROM operations.report_journey_recent WHERE service_date=$1::text::date AND journey_id=$2::bigint LIMIT 1) r",&[&date,&journey_id])?)
    }else{return Err("Train id must be the bounded id returned by /trains".into());};
    let mut result=base(now,"train","canonical_journey_or_live_state","current/recent exact state");
    result["trainId"]=json!(id);result["journey"]=record;Ok(result)
}
pub(super) fn pilot(store:&mut Store,now:DateTime<Utc>)->Result<Value>{
    let coverage=first(rows(store,"SELECT row_to_json(r)::text FROM (SELECT min(service_date)::text AS first_date,max(service_date)::text AS last_date,count(DISTINCT service_date)::int AS service_days,sum(poll_count)::bigint AS polls,sum(successful_poll_count)::bigint AS successful_polls,sum(matched_madrid_count)::bigint AS matched_madrid,sum(response_bytes)::bigint AS response_bytes FROM operations.report_feed_coverage coverage WHERE EXISTS(SELECT 1 FROM operations.report_finalization finalization WHERE finalization.service_date=coverage.service_date AND finalization.status='verified')) r",&[])?);
    let size=first(rows(store,"SELECT row_to_json(r)::text FROM (SELECT * FROM operations.report_database_size LIMIT 1) r",&[])?);
    let samples=rows(store,"SELECT row_to_json(r)::text FROM (SELECT sampled_at,database_bytes FROM operations.telegram_resource_sample WHERE database_bytes IS NOT NULL ORDER BY sampled_at DESC LIMIT 720) r",&[])?;
    let (delta,hours,projection)=growth(&samples);
    let mut result=base(now,"pilot","verified_finalized_feed_coverage+database_size+resource_samples","bounded aggregate and hourly numeric samples");
    merge(&mut result,json!({"startedServiceDate":coverage["first_date"],"latestServiceDate":coverage["last_date"],"serviceDays":num(&coverage["service_days"]),
        "polls":num(&coverage["polls"]),"successfulPolls":num(&coverage["successful_polls"]),"matchedMadrid":num(&coverage["matched_madrid"]),
        "responseBytes":num(&coverage["response_bytes"]),"databaseBytes":nullable_num(&size["database_bytes"]),
        "measuredDatabaseGrowthBytes":delta,"measuredGrowthHours":hours,"projectedVariableGrowth14DaysBytes":projection}));
    Ok(result)
}
#[cfg(not(feature="production-candidate"))]
pub fn run(f:&Value)->Result<Value>{
    let mut store=super::state::connect_local()?;
    let now=DateTime::parse_from_rfc3339(f["now"].as_str().ok_or("now")?)?.with_timezone(&Utc);
    let mut results=Vec::new();
    for a in f["actions"].as_array().ok_or("actions")?{
        let id=a["id"].as_i64().unwrap_or(0);
        let value=match a["op"].as_str(){
            Some("parse")=>match parse_command(a["text"].as_str().ok_or("text")?,now){Ok(x)=>json!({"ok":x}),Err(e)=>json!({"error":e.to_string()})},
            Some("lineCandidates")=>candidates(&mut store,a["query"].as_str().ok_or("query")?,true)?,
            Some("stationCandidates")=>candidates(&mut store,a["query"].as_str().ok_or("query")?,false)?,
            Some("daily")=>daily(&mut store,&report_date(a["date"].as_str(),now)?,now)?,
            Some("line")=>scope(&mut store,id,&report_date(a["date"].as_str(),now)?,now,true)?,
            Some("station")=>scope(&mut store,id,&report_date(a["date"].as_str(),now)?,now,false)?,
            Some("status")=>status(&mut store,now)?,
            Some("incidents")=>incidents(&mut store,now)?,
            Some("trains")=>trains(&mut store,id,now)?,
            Some("train")=>train(&mut store,a["trainId"].as_str().ok_or("train id")?,now)?,
            Some("pilot")=>pilot(&mut store,now)?,
            _=>return Err("unknown Telegram reporting action".into())
        };
        results.push(value);
    }
    Ok(json!(results))
}
