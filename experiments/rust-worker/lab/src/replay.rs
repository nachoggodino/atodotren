//! Keyset-paged native replay of actual evidence, retaining only stop states and metadata.
use crate::{evidence_writer,reduce_typed::{State,Counts,Evidence,Classification}};
use serde_json::{Value,json};
use std::collections::BTreeMap;
use postgres::IsolationLevel;
type Result<T>=std::result::Result<T,Box<dyn std::error::Error>>;
const PAGE:&str="SELECT jsonb_build_object(
 'classification',evidence_classification,'stopSequence',stop_sequence,
 'capturedAt',trunc(extract(epoch from captured_at)*1000)::bigint,
 'sourceTimestamp',source_timestamp,'idempotencyKey',ingest.sha256_to_hex(idempotency_key),
 'arrivalTime',renfe_arrival_time,'arrivalDelay',renfe_arrival_delay,
 'stopRelationship',stop_relationship,'matchingMethod',matching_method,
 'matchingVersion',matching_version,'startDateSource',start_date_source,
 'cursor',jsonb_build_array(captured_at::text,id::text))::text
 FROM ingest.stop_evidence WHERE feed_version_id=$1::text::bigint AND source_trip_id=$2
 AND service_date=$3::text::date AND start_time IS NOT DISTINCT FROM $4
 AND ($5::text IS NULL OR (captured_at,id)>($5::text::timestamptz,$6::text::bigint))
 ORDER BY captured_at,id LIMIT 128";
#[derive(Default)]
struct Metadata{
    first:Option<String>,last:Option<String>,winner:Option<(bool,i64,String,String,String)>,provided:bool
}
impl Metadata{
    fn add(&mut self,e:&Evidence,row:&Value){
        self.first.get_or_insert_with(||e.idempotency_key.clone());self.last=Some(e.idempotency_key.clone());
        self.provided|=row["startDateSource"]=="provided";
        let method=row["matchingMethod"].as_str().expect("method");
        let exact=method.contains("exact");
        let stronger=self.winner.as_ref().map_or(true,|w|(exact,e.captured_at,e.idempotency_key.as_str())>(w.0,w.1,w.2.as_str()));
        if stronger{self.winner=Some((exact,e.captured_at,e.idempotency_key.clone(),method.to_owned(),row["matchingVersion"].as_str().unwrap().to_owned()));}
    }
    fn provenance(&self)->Value{
        match &self.winner{
            Some(w)=>json!({"startDateSource":if self.provided{"provided"}else{"inferred"},"matchingMethod":w.3,"matchingVersion":w.4,"matchingConfidence":if w.0{1.0}else{0.85}}),
            None=>Value::Null,
        }
    }
}
pub fn run(f:&Value)->Result<Value>{
    let mut pg=evidence_writer::connect_local()?;
    let mut tx=pg.build_transaction().isolation_level(IsolationLevel::RepeatableRead).read_only(true).start()?;
    tx.batch_execute("LOCK TABLE ingest.stop_evidence IN ACCESS SHARE MODE")?;
    let stmt=tx.prepare(PAGE)?;
    let mut out=Vec::new();
    for journey in f["journeys"].as_array().ok_or("journeys")?{
        let args=journey["args"].as_array().ok_or("args")?;
        let v=args[0].as_str().ok_or("feed version")?;
        let trip=args[1].as_str().ok_or("trip")?;
        let day=args[2].as_str().ok_or("day")?;
        let start=args[3].as_str();
        let mut states:BTreeMap<i64,State>=BTreeMap::new();
        for stop in journey["stops"].as_array().ok_or("stops")?{
            let seq=stop[0].as_i64().ok_or("seq")?;
            states.insert(seq,State::empty(seq,stop[1].as_i64().ok_or("arrival")?));
        }
        let mut meta=Metadata::default();let mut counts=Counts::default();let(mut canceled,mut unresolved)=(false,0);
        let mut cursor:Option<(String,String)>=None;
        let mut pages=0;
        loop{
            let capture=cursor.as_ref().map(|c|c.0.as_str());
            let id=cursor.as_ref().map(|c|c.1.as_str());
            let rows=tx.query(&stmt,&[&v,&trip,&day,&start,&capture,&id])?;
            let n=rows.len();pages+=1;
            for row in rows{
                let row:Value=serde_json::from_str(&row.get::<_,String>(0))?;
                let e:Evidence=serde_json::from_value(row.clone())?;
                meta.add(&e,&row);
                if matches!(e.classification,Classification::TripCancellation){canceled=true;}
                else if let Some(seq)=e.stop_sequence{
                    if let Some(s)=states.get_mut(&seq){s.apply(&e,&mut counts);}else{unresolved+=1;}
                }
                cursor=Some((row["cursor"][0].as_str().unwrap().to_owned(),row["cursor"][1].as_str().unwrap().to_owned()));
            }
            if n<128{break}
        }
        let values:Vec<_>=states.into_values().map(|mut s|{s.materialize_signature();s}).collect();
        out.push(json!({"states":values,"counts":counts,"unresolved":unresolved,"canceled":canceled,"cursor":cursor,
            "firstId":meta.first,"lastId":meta.last,"provenance":meta.provenance(),"pages":pages}));
    }
    tx.rollback()?;Ok(json!(out))
}
