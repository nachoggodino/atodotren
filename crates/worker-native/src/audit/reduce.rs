use serde_json::{Value,json};
use std::collections::BTreeMap;

fn num(v:&Value)->Option<i64>{v.as_i64()}
fn state(seq:i64,scheduled:i64)->Value{
    json!({"stopSequence":seq,"scheduledArrivalAt":scheduled,"renfeArrivalAt":null,"providedDelay":null,"derivedDelay":null,"discrepancy":null,"firstPresenceAt":null,"selectedDelay":null,"selectedDelaySource":null,"status":"pending","firstCapturedAt":null,"selectedCapturedAt":null,"selectedSourceAt":null,"selectedIdempotencyKey":null,"stopRelationship":"SCHEDULED","selectedSignature":null})
}
pub fn run(f:&Value)->Value{
    let mut output=Vec::new();
    for journey in f["journeys"].as_array().unwrap(){
        let mut states:BTreeMap<i64,Value>=journey["stops"].as_array().unwrap().iter().map(|s|{
            let seq=s[0].as_i64().unwrap(); (seq,state(seq,s[1].as_i64().unwrap()))
        }).collect();
        let(mut stale,mut duplicate,mut unresolved,mut canceled)=(0,0,0,false);
        for e in journey["evidence"].as_array().unwrap(){
            let class=e["classification"].as_str().unwrap();
            if class=="trip_cancellation"{canceled=true;continue;}
            let Some(seq)=num(&e["stopSequence"])else{continue};
            let Some(s)=states.get_mut(&seq)else{unresolved+=1;continue};
            let captured=e["capturedAt"].as_i64().unwrap();
            let source=num(&e["sourceTimestamp"]).map(|n|n*1000);
            let instant=source.unwrap_or(captured);
            if s["firstCapturedAt"].is_null(){s["firstCapturedAt"]=json!(captured)}
            if class=="observed_presence"{
                if num(&s["firstPresenceAt"]).map_or(true,|old|instant<old){s["firstPresenceAt"]=json!(instant);}
                if s["status"]!="skipped"&&s["status"]!="canceled"{s["status"]=json!("observed_presence")}
                continue;
            }
            if class=="stop_skipped"{s["status"]=json!("skipped");s["stopRelationship"]=e["stopRelationship"].clone();continue;}
            if class!="reported_prediction"{continue}
            let signature=json!(json!([e["arrivalTime"],e["arrivalDelay"],e["stopRelationship"]]).to_string());
            if signature==s["selectedSignature"]{duplicate+=1;continue;}
            let previous=num(&s["selectedSourceAt"]).or_else(||num(&s["selectedCapturedAt"]));
            if previous.is_some_and(|p|instant<=p){stale+=1;continue;}
            let arrival=num(&e["arrivalTime"]).map(|n|n*1000);
            let provided=num(&e["arrivalDelay"]);
            let derived=arrival.map(|n|(n-s["scheduledArrivalAt"].as_i64().unwrap())/1000);
            s["selectedSignature"]=signature;
            s["renfeArrivalAt"]=json!(arrival);s["providedDelay"]=json!(provided);s["derivedDelay"]=json!(derived);
            s["discrepancy"]=json!(provided.zip(derived).map(|(p,d)|p-d));
            s["selectedDelay"]=json!(derived.or(provided));
            s["selectedDelaySource"]=json!(if derived.is_some(){Some("arrival_time")}else if provided.is_some(){Some("provided_delay")}else{None});
            s["selectedCapturedAt"]=json!(captured);s["selectedSourceAt"]=json!(source);s["selectedIdempotencyKey"]=e["idempotencyKey"].clone();s["stopRelationship"]=e["stopRelationship"].clone();
            if s["status"]=="pending"{s["status"]=json!("reported_only")}
        }
        let mut lifecycle=Value::Null;
        if canceled{
            let cutoff=states.iter().filter(|(_,s)|!s["firstPresenceAt"].is_null()).map(|(seq,_)|*seq).max();
            lifecycle=json!(if cutoff.is_none(){"canceled"}else{"partially_canceled"});
            for (seq,s) in states.iter_mut(){
                if cutoff.map_or(true,|c|*seq>c){s["status"]=json!("canceled");s["selectedDelay"]=Value::Null;s["selectedDelaySource"]=Value::Null;}
                else if s["status"]=="pending"{s["status"]=json!("missing_evidence")}
            }
        }
        output.push(json!({"states":states.into_values().collect::<Vec<_>>(),"counts":{"stale":stale,"duplicate":duplicate},"unresolved":unresolved,"lifecycle":lifecycle}));
    }
    json!(output)
}
