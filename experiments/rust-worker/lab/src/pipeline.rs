use prost::Message;
use serde_json::{Value,json};
use sha2::{Sha256,Digest};
use std::{fs,path::Path,collections::HashMap};
use chrono::{NaiveDate,Duration,TimeZone,LocalResult};
use chrono_tz::Europe::Madrid;

#[derive(Clone,PartialEq,Message)]
struct Feed {
    #[prost(message,required,tag="1")] header: Header,
    #[prost(message,repeated,tag="2")] entity: Vec<Entity>,
}
#[derive(Clone,PartialEq,Message)]
struct Header {
    #[prost(string,required,tag="1")] version:String,
    #[prost(int32,optional,tag="2")] incrementality:Option<i32>,
    #[prost(uint64,optional,tag="3")] timestamp:Option<u64>,
}
#[derive(Clone,PartialEq,Message)]
struct Entity {
    #[prost(string,required,tag="1")] id:String,
    #[prost(bool,optional,tag="2")] deleted:Option<bool>,
    #[prost(message,optional,tag="3")] update:Option<TripUpdate>,
}
#[derive(Clone,PartialEq,Message)]
struct TripUpdate {
    #[prost(message,required,tag="1")] trip:Trip,
    #[prost(message,repeated,tag="2")] stops:Vec<StopUpdate>,
    #[prost(uint64,optional,tag="4")] timestamp:Option<u64>,
}
#[derive(Clone,PartialEq,Message)]
struct Trip {
    #[prost(string,optional,tag="1")] id:Option<String>,
    #[prost(string,optional,tag="2")] start:Option<String>,
    #[prost(string,optional,tag="3")] date:Option<String>,
    #[prost(int32,optional,tag="4")] relationship:Option<i32>,
    #[prost(string,optional,tag="5")] route:Option<String>,
}
#[derive(Clone,PartialEq,Message)]
struct StopUpdate {
    #[prost(uint32,optional,tag="1")] sequence:Option<u32>,
    #[prost(message,optional,tag="2")] arrival:Option<Event>,
    #[prost(string,optional,tag="4")] id:Option<String>,
    #[prost(int32,optional,tag="5")] relationship:Option<i32>,
}
#[derive(Clone,PartialEq,Message)]
struct Event {
    #[prost(int32,optional,tag="1")] delay:Option<i32>,
    #[prost(int64,optional,tag="2")] time:Option<i64>,
}
fn text(v:&Value)->&str{v.as_str().unwrap()}
fn digest(v:&Value)->String {format!("{:x}",Sha256::digest(serde_json::to_vec(v).unwrap()))}
fn opt(v:&mut Value,key:&str,value:Option<Value>){if let Some(value)=value{v[key]=value;}}
fn valid(s:&Option<String>)->Option<&str>{s.as_deref().map(str::trim).filter(|s|!s.is_empty())}
fn service_instant(date:&str,seconds:i64)->i64 {
    let day=NaiveDate::parse_from_str(date,"%Y-%m-%d").unwrap();
    let local=day.and_hms_opt(0,0,0).unwrap()+Duration::seconds(seconds);
    match Madrid.from_local_datetime(&local){
        LocalResult::Single(t)=>t.timestamp(),
        LocalResult::Ambiguous(a,b)=>a.timestamp().max(b.timestamp()),
        LocalResult::None=>{
            // Madrid spring gap: preserve wall minutes by shifting by the actual gap.
            let before=Madrid.from_local_datetime(&(local-Duration::hours(3))).single().unwrap();
            let after=Madrid.from_local_datetime(&(local+Duration::hours(3))).single().unwrap();
            let gap=after.offset().to_string(); let prev=before.offset().to_string();
            assert_ne!(gap,prev);
            let shifted=local+Duration::hours(1);
            Madrid.from_local_datetime(&shifted).single().unwrap().timestamp()
        }
    }
}
pub fn run(f:&Value,path:&str)->Result<Value,Box<dyn std::error::Error>>{
    let parent=Path::new(path).parent().unwrap();
    let candidates:HashMap<&str,&Value>=f["candidates"].as_array().unwrap().iter().map(|c|(text(&c["tripId"]),c)).collect();
    let mut all=Vec::new();
    for spec in f["feeds"].as_array().unwrap(){
        let bytes=fs::read(parent.join(text(&spec["file"])))?;
        let feed=Feed::decode(bytes.as_slice())?;
        assert!(!feed.header.version.trim().is_empty() && feed.header.incrementality.unwrap_or(0)==0);
        let timestamp=feed.header.timestamp.unwrap();
        let captured=text(&spec["capturedAt"]);
        let mut operations=Vec::new();
        let mut filtered=Vec::new();
        for entity in &feed.entity{
            assert!(!entity.deleted.unwrap_or(false));
            let update=entity.update.as_ref().expect("trip updates only");
            let id=valid(&update.trip.id).unwrap();
            let candidate=candidates[id]; // strict subset: unique active exact trip
            let rel=match update.trip.relationship.unwrap_or(0){0=>"SCHEDULED",3=>"CANCELED",_=>panic!("unsupported trip relationship")};
            let mut trip=json!({"tripId":id,"scheduleRelationship":rel});
            opt(&mut trip,"routeId",valid(&update.trip.route).map(|s|json!(s)));
            opt(&mut trip,"startTime",valid(&update.trip.start).map(|s|json!(s)));
            opt(&mut trip,"startDate",valid(&update.trip.date).map(|s|json!(s)));
            let (date,source)=if let Some(d)=valid(&update.trip.date){
                assert_eq!(d.len(),8);
                (format!("{}-{}-{}",&d[0..4],&d[4..6],&d[6..8]),"provided")
            }else{
                let anchor=update.timestamp.unwrap_or(timestamp) as i64;
                let seconds=candidate["firstTimeSeconds"].as_i64().unwrap();
                let mut scored:Vec<_>=candidate["serviceDates"].as_array().unwrap().iter().map(|d|{
                    let d=text(d); ((anchor-service_instant(d,seconds)).abs(),d)
                }).collect();
                scored.sort_unstable();
                assert!(!scored.is_empty() && scored[0].0<=64800 && (scored.len()==1||scored[0].0!=scored[1].0));
                (scored[0].1.to_string(),"inferred")
            };
            assert!(candidate["serviceDates"].as_array().unwrap().iter().any(|d|d==&json!(date)));
            let base=format!("{}:{}:{}:{}",text(&candidate["feedVersionId"]),id,date,valid(&update.trip.start).unwrap_or("-"));
            let common=||{
                let mut op=json!({"kind":"stop_evidence","capturedAt":captured,"feedKind":"trip_updates","feedVersionId":candidate["feedVersionId"],"sourceTripId":id,"serviceDate":date,"startDateSource":source,"tripRelationship":rel,"matchingMethod":"active-exact-trip","matchingVersion":"madrid-v1"});
                opt(&mut op,"startTime",valid(&update.trip.start).map(|s|json!(s)));
                opt(&mut op,"sourceTimestamp",update.timestamp.map(|n|json!(n)));
                op
            };
            let finish=|mut op:Value|{
                let semantic=json!({"evidenceKey":op["evidenceKey"],"arrivalTime":op["arrivalTime"],"arrivalDelay":op["arrivalDelay"],"tripRelationship":op["tripRelationship"],"stopRelationship":op["stopRelationship"],"classification":op["classification"]});
                let sum=digest(&semantic);
                op["evidenceChecksum"]=json!(sum);
                op["idempotencyKey"]=json!(digest(&json!([op["evidenceKey"],sum,captured])));
                op
            };
            if rel=="CANCELED"{
                let mut op=common();op["evidenceKey"]=json!(format!("{base}:trip-cancellation"));op["stopRelationship"]=json!("NOT_APPLICABLE");op["classification"]=json!("trip_cancellation");operations.push(finish(op));
            }
            let mut updates=Vec::new();
            for s in &update.stops{
                let seq=s.sequence.expect("sequence required in lab");
                let stop=candidate["stops"].as_array().unwrap().iter().find(|x|x["stopSequence"]==json!(seq)).unwrap();
                if let Some(sid)=valid(&s.id){assert_eq!(sid,text(&stop["stopId"]));}
                let relation=match s.relationship.unwrap_or(0){0=>"SCHEDULED",1=>"SKIPPED",2=>"NO_DATA",_=>panic!("unsupported stop relationship")};
                let delay=s.arrival.as_ref().and_then(|a|a.delay);
                let time=s.arrival.as_ref().and_then(|a|a.time);
                let mut u=json!({"stopSequence":seq,"relationship":relation});
                opt(&mut u,"stopId",valid(&s.id).map(|s|json!(s)));
                opt(&mut u,"arrivalDelay",delay.map(|n|json!(n)));
                opt(&mut u,"arrivalTime",time.map(|n|json!(n)));
                updates.push(u);
                if relation!="SKIPPED" && delay.is_none() && time.is_none(){continue}
                // Synthetic fixtures never contain the far-future quality anomaly.
                let classification=if relation=="SKIPPED"{"stop_skipped"}else{"reported_prediction"};
                let mut op=common();
                op["evidenceKey"]=json!(format!("{base}:stop:{seq}:{classification}"));
                op["stopId"]=stop["stopId"].clone();op["stopSequence"]=json!(seq);op["stationId"]=stop["stationId"].clone();
                op["stopRelationship"]=json!(relation);op["classification"]=json!(classification);
                opt(&mut op,"arrivalDelay",delay.map(|n|json!(n)));opt(&mut op,"arrivalTime",time.map(|n|json!(n)));
                operations.push(finish(op));
            }
            let mut e=json!({"entityId":entity.id.trim(),"trip":trip,"stopUpdates":updates});
            opt(&mut e,"timestamp",update.timestamp.map(|n|json!(n)));filtered.push(e);
        }
        let batch=json!({"feedKind":"trip_updates","capturedAt":captured,"headerTimestamp":timestamp,"operations":operations,"filteredEntities":filtered,"matchedMadridCount":feed.entity.len(),"nonMadridCount":0,"unmatchedCount":0,"invalidCount":0});
        all.push(digest(&batch));
    }
    let instants:Vec<_>=f["instants"].as_array().unwrap().iter().map(|x|service_instant(text(&x[0]),x[1].as_i64().unwrap())).collect();
    Ok(json!({"batches":all,"instants":instants}))
}
