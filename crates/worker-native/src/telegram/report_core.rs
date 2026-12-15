//! Telegram reporting policies and bounded command syntax.
use chrono::{DateTime, Days, NaiveDate, Utc};
use chrono_tz::Europe::Madrid;
use serde_json::{json, Value};
use unicode_normalization::{UnicodeNormalization, char::is_combining_mark};

pub type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
pub fn service_date(now:DateTime<Utc>)->NaiveDate{now.with_timezone(&Madrid).date_naive()}
fn date_shape(s:&str)->bool{
    s.len()==10&&s.bytes().enumerate().all(|(i,b)|if i==4||i==7{b==b'-'}else{b.is_ascii_digit()})
}
pub fn report_date(input:Option<&str>,now:DateTime<Utc>)->Result<String>{
    let current=service_date(now);
    let date=match input {
        None|Some("")=>current,
        Some("yesterday")=>current.checked_sub_days(Days::new(1)).ok_or("Date out of range")?,
        Some(value) if date_shape(value)=>NaiveDate::parse_from_str(value,"%Y-%m-%d").map_err(|_|"Date must be a real ISO calendar date")?,
        _=>return Err("Date must be yesterday or YYYY-MM-DD".into())
    };
    if !(-400..=1).contains(&date.signed_duration_since(current).num_days()){
        return Err("Date must be within 400 days before or one day after the current Madrid service date".into());
    }
    Ok(date.to_string())
}
pub fn parse_command(text:&str,now:DateTime<Utc>)->Result<Value>{
    let compact=text.split_whitespace().collect::<Vec<_>>().join(" ");
    let len=compact.encode_utf16().count();
    if !(1..=300).contains(&len){return Err("Command must contain 1 through 300 characters".into());}
    let mut tokens=compact.split(' ');
    let first=tokens.next().unwrap_or("");
    let cmd=first.strip_prefix('/').ok_or("Use /help for supported commands")?;
    let (name,suffix)=cmd.split_once('@').map_or((cmd,None),|(n,s)|(n,Some(s)));
    if name.is_empty()||!name.bytes().all(|b|b.is_ascii_lowercase())||
       suffix.is_some_and(|s|s.is_empty()||!s.bytes().all(|b|b.is_ascii_alphanumeric()||b==b'_')){
        return Err("Use /help for supported commands".into());
    }
    let args:Vec<_>=tokens.collect();
    let mut result=json!({"name":name});
    match name{
        "status"|"incidents"|"resources"|"pilot"|"help"=>{
            if !args.is_empty(){return Err(format!("/{name} does not accept arguments").into());}
        },
        "daily"=>{
            if args.len()>1{return Err("/daily accepts at most one date".into());}
            if let Some(date)=args.first(){result["date"]=json!(report_date(Some(date),now)?);}
        },
        "line"|"station"=>{
            if args.is_empty(){return Err(format!("/{name} requires a name").into());}
            let last=args.last().copied().unwrap_or("");
            let has_date=last=="yesterday"||date_shape(last);
            if has_date{result["date"]=json!(report_date(Some(last),now)?);}
            let query=args[..args.len()-usize::from(has_date)].join(" ");
            if !(1..=100).contains(&query.encode_utf16().count()){
                return Err(format!("/{name} name must contain 1 through 100 characters").into());
            }
            result["query"]=json!(query);
        },
        "trains"|"train"=>{
            let query=args.join(" ");
            let limit=if name=="train"{110}else{100};
            if !(1..=limit).contains(&query.encode_utf16().count()){
                return Err(if name=="train"{"/train requires the id returned by /trains"}else{"/trains requires a bounded line name"}.into());
            }
            result[if name=="train"{"trainId"}else{"query"}]=json!(query);
        },
        _=>return Err(format!("Unknown command /{name}; use /help").into())
    }
    Ok(result)
}
pub fn normalized(input:&str)->String{
    let mut result=String::new();
    let mut space=false;
    for c in input.nfd().filter(|c|!is_combining_mark(*c)).flat_map(char::to_lowercase){
        if c.is_ascii_lowercase()||c.is_ascii_digit(){
            if space&&!result.is_empty(){result.push(' ');}
            result.push(c);space=false;
        }else{space=true;}
    }
    result
}
pub fn compact(input:&str)->String{normalized(input).replace(' ',"")}
pub fn score(query:&str,values:&[String])->i64{
    values.iter().map(|value|{
        let n=normalized(value);
        if n==query{100}
        else if n.starts_with(query){80-(n.len()-query.len()).min(20) as i64}
        else if let Some(position)=n.find(query){60-position.min(30) as i64}
        else{0}
    }).max().unwrap_or(0)
}
pub fn num(v:&Value)->f64{
    v.as_f64().or_else(||v.as_str().and_then(|s|s.parse::<f64>().ok())).filter(|x|x.is_finite()).unwrap_or(0.0)
}
pub fn nullable_num(v:&Value)->Option<f64>{(!v.is_null()).then(||num(v))}
pub fn scalar(v:&Value)->String{
    match v{Value::String(s)=>s.clone(),Value::Null=>"n/a".into(),Value::Number(n)=>if n.is_f64(){ryu_js::Buffer::new().format(n.as_f64().unwrap_or(0.0)).to_owned()}else{n.to_string()},Value::Bool(b)=>b.to_string(),_=>"unavailable".into()}
}
pub fn instant(v:&Value)->Option<String>{
    v.as_str().map(|s|DateTime::parse_from_rfc3339(s)
        .map(|at|at.with_timezone(&Utc).to_rfc3339_opts(chrono::SecondsFormat::Millis,true)).unwrap_or_else(|_|s.to_owned()))
}
pub fn date_text(v:&Value)->String{v.as_str().and_then(|s|s.get(..10)).unwrap_or("").into()}
pub fn median(hist:&Value,sample:f64)->Option<i64>{
    let a=hist.as_array()?;
    if sample<=0.0||a.len()!=72{return None;}
    let target=((sample-1.0)/2.0).floor()+1.0;
    let mut cumulative=0.0;
    for (i,n) in a.iter().enumerate(){
        cumulative+=num(n);
        if cumulative>=target{return Some(match i{0=>-315,71=>1815,_=>-300+(i as i64-1)*30+15});}
    }
    None
}
pub fn rate(n:f64,d:f64)->Option<f64>{(d>0.0).then(||n/d)}
pub fn metrics(row:&Value)->Value{
    let scheduled=num(&row["scheduled_opportunities"]);let usable=num(&row["valid_delay_observations"]);
    let punctual=num(&row["punctual_count"]);let canceled=num(&row["canceled_count"]);
    let missing=num(&row["missing_evidence_count"]);let signed=num(&row["signed_delay_sum"]);
    json!({"scheduledStopOpportunities":scheduled,"usableObservations":usable,"coverage":rate(usable,scheduled),
        "punctualCount":punctual,"punctuality":rate(punctual,usable),"averageArrivalDelaySeconds":rate(signed,usable),
        "medianArrivalDelaySeconds":median(&row["delay_histogram"],usable),"canceled":canceled,"canceledRate":rate(canceled,scheduled),
        "missingEvidence":missing,"missingEvidenceRate":rate(missing,scheduled)})
}
pub fn base(now:DateTime<Utc>,kind:&str,source:&str,precision:&str)->Value{
    json!({"contractVersion":"report-v1","generatedAt":now.to_rfc3339_opts(chrono::SecondsFormat::Millis,true),
        "timezone":"Europe/Madrid","kind":kind,"source":source,"precision":precision})
}
pub const AGGREGATE_PRECISION:&str="counts/sums exact within aggregate; median uses h30-v1 30-second histogram midpoint";
pub fn parse_instant(value:&Value)->Option<DateTime<Utc>>{value.as_str().and_then(|s|DateTime::parse_from_rfc3339(s).ok()).map(|x|x.with_timezone(&Utc))}
pub fn growth(rows:&[Value])->(Option<f64>,Option<f64>,Option<f64>){
    let Some(latest)=rows.first() else{return (None,None,None)};
    let (Some(at),Some(bytes))=(parse_instant(&latest["sampled_at"]),nullable_num(&latest["database_bytes"])) else{return (None,None,None)};
    for row in rows.iter().skip(1){
        let (Some(old),Some(old_bytes))=(parse_instant(&row["sampled_at"]),nullable_num(&row["database_bytes"])) else{continue};
        let ms=(at-old).num_milliseconds();
        if ms<21_600_000||service_date(old)==service_date(at){continue;}
        let delta=bytes-old_bytes;
        return (Some(delta),Some(ms as f64/3_600_000.0),(delta>=0.0).then(||(delta/ms as f64*14.0*86_400_000.0).round()));
    }
    (None,None,None)
}
#[cfg(test)]
mod tests{
    use super::*;
    fn at(s:&str)->DateTime<Utc>{DateTime::parse_from_rfc3339(s).unwrap().with_timezone(&Utc)}
    #[test]fn command_and_date_bounds(){
        let now=at("2026-08-23T11:30:00Z");
        for (text,expected) in [
            ("/daily yesterday",json!({"name":"daily","date":"2026-08-22"})),
            (" /line@my_bot  C-1 2026-08-22 ",json!({"name":"line","query":"C-1","date":"2026-08-22"})),
            ("/station Nuevos Ministerios",json!({"name":"station","query":"Nuevos Ministerios"})),
            ("/trains C1",json!({"name":"trains","query":"C1"})),
            ("/train live:123",json!({"name":"train","trainId":"live:123"})),
            ("/help",json!({"name":"help"}))]{
            assert_eq!(parse_command(text,now).unwrap(),expected);
        }
        for text in ["/sql select 1","/daily 2024-01-01","/daily 2026-02-30","/daily 2026-8-23","/line yesterday","/help x","/LINE C1","/help@","/daily 2026-08-25"]{
            assert!(parse_command(text,now).is_err(),"{text}");
        }
        assert!(parse_command(&format!("/line {}","😀".repeat(51)),now).is_err());
        assert_eq!(report_date(None,at("2026-03-28T23:30:00Z")).unwrap(),"2026-03-29");
        assert_eq!(report_date(None,at("2026-10-24T22:30:00Z")).unwrap(),"2026-10-25");
    }
    #[test]fn lookup_and_metric_contract(){
        assert_eq!(normalized("  Estación Átocha-Cercanías "),"estacion atocha cercanias");
        assert_eq!(compact("C-1"),"c1");
        assert_eq!(score("c1",&["c10".into(),"c1".into()]),100);
        assert_eq!(score("atocha",&["madrid atocha".into()]),53);
        let mut h=vec![0;72];h[11]=3;
        assert_eq!(median(&json!(h),3.0),Some(15));
        assert_eq!(metrics(&Value::Null)["coverage"],Value::Null);
        let row=json!({"scheduled_opportunities":"10","valid_delay_observations":"8","punctual_count":"7",
            "signed_delay_sum":"160","canceled_count":1,"missing_evidence_count":1,"delay_histogram":h});
        let m=metrics(&row);
        assert_eq!(m["coverage"],json!(0.8));assert_eq!(m["punctuality"],json!(0.875));
        assert_eq!(m["averageArrivalDelaySeconds"],json!(20.0));assert_eq!(m["medianArrivalDelaySeconds"],Value::Null);
    }
}
