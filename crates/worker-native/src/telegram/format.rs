//! Telegram HTML presentation. Escape all dynamic values, retain existing messages.
use super::report_core::{parse_instant,scalar,num};
use chrono::{Datelike,Timelike,NaiveDate};
use chrono_tz::Europe::Madrid;
use serde_json::Value;

pub fn escape(s:&str)->String{s.replace('&',"&amp;").replace('<',"&lt;").replace('>',"&gt;")}
fn esc(v:&Value)->String{escape(&scalar(v))}
fn numeric(v:&Value)->Option<f64>{v.as_f64().or_else(||v.as_str().and_then(|s|s.parse().ok())).filter(|n|n.is_finite())}
fn title(s:&str)->String{format!("<b>{s}</b>")}
fn fixed(n:f64,digits:u32)->String{
    // Match toFixed's half-away-from-zero rounding of the exact binary value.
    // Report ratios and byte units are small enough for a u128 scaled mantissa.
    let bits=n.abs().to_bits();
    let exponent=((bits>>52)&0x7ff) as i32;
    let mantissa=(bits&((1_u64<<52)-1))|if exponent==0{0}else{1_u64<<52};
    let exp=if exponent==0{-1074}else{exponent-1023-52};
    let scale=10_u128.pow(digits);
    let scaled=u128::from(mantissa)*scale;
    let rounded=if exp>=0{
        if exp>=128||scaled>(u128::MAX>>exp){return format!("{n:.digits$}",digits=digits as usize)}
        scaled<<exp
    }else{
        let shift=(-exp) as u32;
        if shift>=128{0}else{
            let whole=scaled>>shift;
            let remainder=scaled&((1_u128<<shift)-1);
            whole+u128::from(remainder>=1_u128<<(shift-1))
        }
    };
    let sign=if n<0.0{"-"}else{""};
    if digits==0{format!("{sign}{rounded}")}
    else{format!("{sign}{}.{:0width$}",rounded/scale,rounded%scale,width=digits as usize)}
}
fn integer(n:f64)->String{
    let rounded=(n+0.5).floor();
    let s=format!("{:.0}",if rounded==0.0{0.0}else{rounded});
    let (sign,rest)=s.strip_prefix('-').map_or(("",s.as_str()),|r|("-",r));
    let mut result=sign.to_owned();
    for (i,c) in rest.chars().enumerate(){if i>0&&(rest.len()-i)%3==0{result.push(',');}result.push(c);}
    result
}
fn int(v:&Value)->String{numeric(v).map(integer).unwrap_or_else(||"Unavailable".into())}
fn pct(v:Option<f64>)->String{v.map(|n|format!("{}%",fixed(n*100.0,1))).unwrap_or_else(||"Unavailable".into())}
fn metric_signal(v:Option<f64>,good:f64,warn:f64)->&'static str{
    match v{None=>"⚪",Some(n) if n>=good=>"🟢",Some(n) if n>=warn=>"🟠",_=>"🔴"}
}
fn delay_signal(v:Option<f64>)->&'static str{
    match v{None=>"⚪",Some(n) if n<=120.0=>"🟢",Some(n) if n<=300.0=>"🟠",_=>"🔴"}
}
fn ratio_signal(v:Option<f64>,warn:f64,critical:f64,inverse:bool)->&'static str{
    match v{None=>"⚪",Some(n) if if inverse{n<critical}else{n>critical}=>"🔴",
        Some(n) if if inverse{n<warn}else{n>warn}=>"🟠",_=>"🟢"}
}
fn duration(v:Option<f64>)->String{
    let Some(n)=v else{return "Unavailable".into()};
    let sign=if n<0.0{"−"}else{""};let seconds=(n.abs()+0.5).floor() as u64;
    if seconds<60{format!("{sign}{seconds}s")}else{format!("{sign}{}m {:02}s",seconds/60,seconds%60)}
}
fn month(n:u32)->&'static str{["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sept","Oct","Nov","Dec"][n.saturating_sub(1).min(11)as usize]}
pub fn format_instant(v:&Value)->String{
    parse_instant(v).map(|d|{let d=d.with_timezone(&Madrid);format!("{:02} {}, {:02}:{:02}",d.day(),month(d.month()),d.hour(),d.minute())}).unwrap_or_else(||"Unavailable".into())
}
fn time(v:&Value)->String{
    parse_instant(v).map(|d|{let d=d.with_timezone(&Madrid);format!("{:02}:{:02}",d.hour(),d.minute())}).unwrap_or_else(||"Unavailable".into())
}
fn service_date(v:&Value)->String{
    let Some(s)=v.as_str() else{return "Unavailable".into()};
    match s.get(..10).and_then(|s|NaiveDate::parse_from_str(s,"%Y-%m-%d").ok()){
        Some(d)=>format!("{:02} {} {}",d.day(),month(d.month()),d.year()),None=>escape(s)
    }
}
pub fn compact_code(s:&str)->String{
    let trimmed=s.trim();
    let Some(first)=trimmed.chars().next() else{return s.into()};
    if !matches!(first,'c'|'C'){return s.into();}
    let suffix=trimmed[1..].trim_start_matches(|c:char|c.is_whitespace()||c=='-');
    let digits=suffix.bytes().take_while(|b|b.is_ascii_digit()).count();
    if digits>0&&(suffix.len()==digits||(suffix.len()==digits+1&&suffix.as_bytes()[digits].is_ascii_alphabetic())){
        format!("C{suffix}")
    }else{s.into()}
}
fn key(v:&Value)->String{if v.is_null()||v.is_object()||v.is_array(){"Unavailable".into()}else{scalar(v).replace('.'," · ").replace('_'," ")}}
fn byte_value(n:Option<f64>,unavailable:&str)->String{
    let Some(n)=n else{return unavailable.into()};
    if n>=1073741824.0{format!("{} GiB",fixed(n/1073741824.0,2))}
    else if n>=1048576.0{format!("{} MiB",fixed(n/1048576.0,1))}
    else if n>=1024.0{format!("{} KiB",fixed(n/1024.0,1))}
    else{format!("{} B",fixed((n+0.5).floor(),0))}
}
fn bytes(v:&Value)->String{byte_value(numeric(v),"Unavailable")}
fn signed_bytes(n:f64)->String{format!("{}{}",if n>=0.0{"+"}else{"−"},byte_value(Some(n.abs()),"unavailable"))}
fn fallback<'a>(a:&'a Value,b:&'a Value)->&'a Value{if a.is_null(){b}else{a}}
fn items(v:&Value)->&[Value]{v.as_array().map(Vec::as_slice).unwrap_or(&[])}
fn metrics(m:&Value)->String{
    let punctual=numeric(&m["punctuality"]);let average=numeric(&m["averageArrivalDelaySeconds"]);
    let median=numeric(&m["medianArrivalDelaySeconds"]);let coverage=numeric(&m["coverage"]);
    [
        "<b>Reliability</b>".into(),
        format!("{} Punctual within 2 min: <b>{}</b>",metric_signal(punctual,0.8,0.5),pct(punctual)),
        format!("{} Average delay: <b>{}</b>",delay_signal(average),duration(average)),
        format!("{} Median delay: <b>~{}</b>",delay_signal(median),duration(median)),
        "".into(),"<b>Evidence</b>".into(),
        format!("{} Coverage: <b>{}</b> · {} / {} stop calls",metric_signal(coverage,0.8,0.6),pct(coverage),
            integer(num(&m["usableObservations"])),integer(num(&m["scheduledStopOpportunities"]))),
        format!("❌ Canceled stop calls: <b>{}</b> · {}",integer(num(&m["canceled"])),pct(numeric(&m["canceledRate"]))),
        format!("❓ Missing evidence: <b>{}</b> · {}",integer(num(&m["missingEvidence"])),pct(numeric(&m["missingEvidenceRate"])))
    ].join("\n")
}
fn rankings(r:&Value)->String{
    let line=&r["worstLine"];let station=&r["worstStation"];
    let l=if line.is_null(){"Not enough evidence".into()}else{
        format!("{} · <b>{}</b> punctual · n={}",escape(&compact_code(line["code"].as_str().unwrap_or(""))),pct(numeric(&line["punctuality"])),scalar(&line["sampleSize"]))};
    let s=if station.is_null(){"Not enough evidence".into()}else{
        format!("{} · <b>{}</b> punctual · n={}",esc(&station["name"]),pct(numeric(&station["punctuality"])),scalar(&station["sampleSize"]))};
    format!("<b>Lowest punctuality (minimum sample applied)</b>\n🔻 Line: {l}\n🔻 Station: {s}")
}
fn aggregate(r:&Value,kind:&str)->String{
    let date=service_date(&r["serviceDate"]);
    let heading=match kind{"daily"=>format!("🚆 Madrid Cercanías · {date}"),"line"=>format!("🚆 {} · {date}",escape(&compact_code(r["line"]["code"].as_str().unwrap_or("")))),_=>format!("🚉 {} · {date}",esc(&r["station"]["name"]))};
    let state=if kind=="daily"{if r["finalization"]["status"]=="verified"{"✅ Verified daily aggregate"}else{"⏳ Live aggregate · not finalized"}}else{"📊 Stop-call aggregate"};
    let rank=if kind=="daily"{format!("\n\n{}",rankings(r))}else{String::new()};
    format!("{}\n<i>{state}</i>\n\n{}{rank}\n\n<i>Stop-call metrics · punctual means ≤2 min · median is approximate</i>",title(&heading),metrics(&r["metrics"]))
}
fn status(r:&Value)->String{
    let ing=&r["ingestion"];let c=&r["canonical"];let f=&r["latestFinalization"];let feed=&r["staticFeed"];
    let monitors=items(&r["openMonitorEpisodes"]);let good=num(&r["openIncidents"])==0.0&&monitors.is_empty();
    let signal=if good{"🟢"}else{"🟠"};
    let finalization=if f.is_null(){"⚪ No finalized service day yet".into()}else{
        format!("{} {} · <b>{}</b> · {} journeys",if f["status"]=="verified"{"✅"}else{"🟠"},service_date(&f["service_date"]),esc(&f["status"]),int(&f["source_journey_count"]))};
    let mut lines=vec![title(&format!("{signal} System status")),format!("<i>{}</i>",format_instant(&r["generatedAt"])),
        "".into(),"<b>Ingestion</b>".into(),
        format!("{signal} Open incidents: <b>{}</b> · bot monitors: <b>{}</b>",scalar(&r["openIncidents"]),monitors.len()),
        format!("Latest durable cycle: <b>{}</b>",format_instant(&ing["last_durable_cycle_at"])),
        format!("Latest successful poll: <b>{}</b>",format_instant(&ing["latest_successful_poll_at"])),
        format!("Fresh vehicles: <b>{}</b> · retained states {}",int(&ing["fresh_vehicle_count"]),int(&ing["live_vehicle_count"])),
        format!("Spool: <b>{} pending</b> · {}",int(&ing["spool_pending_count"]),bytes(&ing["spool_bytes"])),
        format!("Unresolved evidence: <b>{}</b>",int(&ing["unresolved_evidence_count"])),
        "".into(),"<b>Canonical journeys</b>".into(),
        format!("Open: <b>{}</b> · closed {}",int(&c["open_journeys"]),int(&c["closed_journeys"])),
        format!("Latest update: <b>{}</b>",format_instant(&c["latest_canonical_update_at"])),
        "".into(),"<b>Finalization</b>".into(),finalization,"".into(),"<b>Static timetable</b>".into(),
        format!("Latest fetch: <b>{}</b>",format_instant(&feed["active_fetched_at"]))];
    if !monitors.is_empty(){lines.push("".into());lines.push("<b>Open monitors</b>".into());lines.extend(monitors.iter().map(|m|format!("• {}",escape(&key(&m["monitor_key"])))));}
    lines.join("\n")
}
fn incidents(r:&Value)->String{
    let entries=items(&r["incidents"]);
    if entries.is_empty(){return "<b>🟢 Incidents</b>\n\nNo open or recent incident episodes.".into();}
    let entries:Vec<_>=entries.iter().map(|v|{
        let active=v["is_open"]==true;
        format!("{} <b>{}</b> · {}\n   {} · {} observations",if active{"🔴"}else{"🟢"},escape(&key(&v["incident_key"])),if active{"ACTIVE"}else{"recovered"},format_instant(&v["last_observed_at"]),int(&v["occurrence_count"]))
    }).collect();
    format!("<b>🚨 Incident episodes</b>\n<i>Open and recovered within 48 hours</i>\n\n{}",entries.join("\n\n"))
}
fn trains(r:&Value)->String{
    let trains=items(&r["trains"]);
    let mut lines=vec![title(&format!("🚆 {} · live trains",escape(&compact_code(r["line"]["code"].as_str().unwrap_or(""))))),
        format!("<i>{} fresh states · showing up to 20</i>",trains.len()),"".into()];
    for t in trains{
        let location=escape(t["station"].as_str().unwrap_or("stop unavailable"));
        let prefix=match t["status"].as_str().unwrap_or(""){"STOPPED_AT"=>"📍 At","INCOMING_AT"=>"↘️ Approaching","IN_TRANSIT_TO"=>"➡️ Next",_=>"📍 Associated stop:"};
        let delay=numeric(&t["delaySeconds"]);
        lines.push(format!("• <code>{}</code> · {prefix} {location}\n  {} Delay: <b>{}</b> · updated {}",esc(&t["trainId"]),delay_signal(delay),duration(delay),time(&t["capturedAt"])));
    }
    lines.extend(["".into(),"<i>Stops are the next or associated Renfe stop, not GPS positions. Tap a train below for details.</i>".into()]);
    lines.join("\n")
}
fn train(r:&Value)->String{
    let row=&r["journey"];let id=esc(&r["trainId"]);
    if row.is_null(){return format!("<b>🚆 Train details</b>\n\nNo current or recent canonical state for <code>{id}</code>.");}
    let code=row["public_code"].as_str().map(compact_code).unwrap_or_else(||"Train".into());
    let destination=if row["final_station_name_es"].is_null(){format!("Associated stop: <b>{}</b>",escape(row["current_station_name_es"].as_str().unwrap_or("Unavailable")))}else{format!("Destination: <b>{}</b>",esc(&row["final_station_name_es"]))};
    let delay=numeric(fallback(&row["final_delay_seconds"],&row["latest_stop_delay"]));
    let mut lines=vec![title(&format!("🚆 {} · {id}",escape(&code))),format!("<i>{}</i>",escape(&key(fallback(&row["lifecycle_status"],&row["current_status"])))),
        "".into(),"<b>Journey</b>".into(),format!("Scheduled: <b>{} → {}</b>",time(&row["scheduled_start_at"]),time(&row["scheduled_end_at"])),destination,
        format!("{} Latest delay: <b>{}</b>",delay_signal(delay),duration(delay)),"".into(),"<b>Evidence</b>".into(),
        format!("First: {}",format_instant(&row["first_evidence_at"])),format!("Latest: {}",format_instant(fallback(&row["last_evidence_at"],&row["captured_at"])))];
    if !row["final_evidence_status"].is_null(){lines.push(format!("Final stop status: <b>{}</b>",escape(&key(&row["final_evidence_status"]))));}
    lines.push(format!("Renfe trip: <code>{}</code>",escape(row["source_trip_id"].as_str().unwrap_or("Unavailable"))));
    lines.join("\n")
}
fn pilot(r:&Value)->String{
    let polls=num(&r["polls"]);let successful=num(&r["successfulPolls"]);
    let rate=(polls>0.0).then(||successful/polls);
    let growth=numeric(&r["measuredDatabaseGrowthBytes"]).map(signed_bytes).unwrap_or_else(||"Unavailable".into());
    let hours=numeric(&r["measuredGrowthHours"]).map(|n|format!(" over {} h",fixed(n,1))).unwrap_or_default();
    let projection=numeric(&r["projectedVariableGrowth14DaysBytes"]).map(|n|format!("+{}",byte_value(Some(n),"Unavailable"))).unwrap_or_else(||"Unavailable".into());
    [
        "<b>🧪 Pilot progress</b>".into(),format!("<i>{} → {} · {} collected finalized days</i>",esc(&r["startedServiceDate"]),esc(&r["latestServiceDate"]),scalar(&r["serviceDays"])),
        "".into(),"<b>Collection</b>".into(),format!("{} Successful polls: <b>{}</b> · {} / {}",metric_signal(rate,0.99,0.95),pct(rate),integer(successful),integer(polls)),
        format!("🚆 Madrid matches: <b>{}</b>",int(&r["matchedMadrid"])),format!("📡 Downloaded: <b>{}</b>",bytes(&r["responseBytes"])),
        "".into(),"<b>Storage</b>".into(),format!("🗄 Database: <b>{}</b>",bytes(&r["databaseBytes"])),format!("📈 Measured growth: <b>{growth}</b>{hours}"),
        format!("🔭 14-day projection: <b>{projection}</b>"),"".into(),"<i>Projection excludes future static-feed and index changes.</i>".into()
    ].join("\n")
}
pub fn report(r:&Value)->String{
    match r["kind"].as_str().unwrap_or(""){"daily"=>aggregate(r,"daily"),"line"=>aggregate(r,"line"),"station"=>aggregate(r,"station"),
        "status"=>status(r),"incidents"=>incidents(r),"trains"=>trains(r),"train"=>train(r),_=>pilot(r)}
}
pub fn help()->&'static str{
    "<b>🚆 Atodotren operations bot</b>\n<i>Private, read-only pilot monitoring</i>\n\n<b>Overview</b>\n/status · current system state\n/daily [date] · daily performance\n/pilot · pilot coverage and storage\n/resources · CPU, memory, disk and database\n/incidents · open and recent episodes\n\n<b>Explore Cercanías</b>\n/line &lt;name&gt; [date]\n/station &lt;name&gt; [date]\n/trains &lt;line&gt;\n/train &lt;id&gt;\n\n<i>Examples: /daily yesterday · /line C1 2026-08-22 · /station Atocha · /trains C1</i>"
}
fn measurement(v:&Value)->Option<f64>{if v["available"]==true{numeric(&v["value"])}else{None}}
fn preferred<'a>(a:&'a Value,b:&'a Value)->&'a Value{if measurement(a).is_some(){a}else{b}}
fn format_measurement(v:&Value,ratio:bool)->String{
    match measurement(v){Some(n)=>if ratio{pct(Some(n))}else{byte_value(Some(n),"unavailable")},
        None=>v["reason"].as_str().map(|s|format!("unavailable ({s})")).unwrap_or_else(||"unavailable".into())}
}
pub fn resources(sample:&Value,trend:&Value,t:&Value)->String{
    let cpu=preferred(&sample["hostCpuRatio"],&sample["telegramProcessCpuRatio"]);
    let mem=preferred(&sample["hostMemoryRatio"],&sample["telegramContainerMemoryRatio"]);
    let disk=preferred(&sample["hostDiskFreeRatio"],&sample["spoolFreeRatio"]);
    let delta=items(trend).first().and_then(|v|measurement(&v["databaseBytes"])).zip(measurement(&sample["databaseBytes"]))
        .map(|(first,current)|format!(" · trend {}",escape(&signed_bytes(current-first)))).unwrap_or_default();
    let c=num(&t["cpuRatio"]);let m=num(&t["memoryRatio"]);
    [
        "<b>🖥 System resources</b>".into(),format!("<i>Snapshot {}</i>",format_instant(&sample["generatedAt"])),"".into(),"<b>Host / service</b>".into(),
        format!("{} CPU: <b>{}</b>",ratio_signal(measurement(cpu),c*0.8,c,false),escape(&format_measurement(cpu,true))),
        format!("{} Memory: <b>{}</b> · bot RSS {}",ratio_signal(measurement(mem),m*0.8,m,false),escape(&format_measurement(mem,true)),escape(&format_measurement(&sample["telegramProcessRssBytes"],false))),
        format!("{} Disk free: <b>{}</b>",ratio_signal(measurement(disk),num(&t["diskWarningRatio"]),num(&t["diskCriticalRatio"]),true),escape(&format_measurement(disk,true))),
        "".into(),"<b>Storage</b>".into(),format!("🗄 Database: <b>{}</b>{delta}",escape(&format_measurement(&sample["databaseBytes"],false))),
        format!("📦 Realtime spool: <b>{}</b>",escape(&format_measurement(&sample["spoolBytes"],false)))
    ].join("\n")
}
pub fn incident(v:&Value)->String{
    let active=v["active"]==true;
    let mut lines=vec![if active{"🔴 <b>ACTIVE INCIDENT</b>".into()}else{"🟢 <b>RECOVERED</b>".into()},
        title(&escape(&key(&v["key"]))),"".into(),format!("Opened: <b>{}</b>",format_instant(&v["openedAt"]))];
    if active&&v.get("observations").is_some(){lines.push(format!("Confirmed observations: <b>{}</b>",esc(&v["observations"])));}
    if !active&&v.get("recoveredAt").is_some(){lines.push(format!("Recovered: <b>{}</b>",format_instant(&v["recoveredAt"])));}
    if let Some(detail)=v["detail"].as_str(){lines.push("".into());lines.push(escape(detail));}
    lines.extend(["".into(),"<i>Use /status or /incidents for more detail.</i>".into()]);
    lines.join("\n")
}
#[cfg(test)]
mod tests{
    use super::*;
    use serde_json::json;
    #[test]fn presentation_helpers(){
        assert_eq!(escape("Atocha & <C1>"),"Atocha &amp; &lt;C1&gt;");
        assert_eq!(compact_code("C-1"),"C1");assert_eq!(compact_code("C8b"),"C8b");
        assert_eq!(fixed(12.25,1),"12.3");assert_eq!(fixed(2.55,1),"2.5");assert_eq!(integer(123456.0),"123,456");
        assert_eq!(format_instant(&json!("2026-09-04T09:30:00Z")),"04 Sept, 11:30");
        assert_eq!(duration(Some(-59.6)),"−1m 00s");
    }
}
