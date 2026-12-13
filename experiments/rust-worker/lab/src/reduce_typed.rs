use serde::{Deserialize,Serialize};
use std::collections::BTreeMap;

#[derive(Deserialize)]
pub struct Fixture { journeys:Vec<Journey> }
#[derive(Deserialize)]
struct Journey { stops:Vec<(i64,i64)>, evidence:Vec<Evidence> }
#[derive(Deserialize)]
#[serde(rename_all="snake_case")]
pub(crate) enum Classification { ReportedPrediction, TripCancellation, StopSkipped, ObservedPresence }
#[derive(Deserialize)]
#[serde(rename_all="camelCase")]
pub(crate) struct Evidence {
    pub classification:Classification, pub stop_sequence:Option<i64>, pub captured_at:i64,
    pub source_timestamp:Option<i64>, pub idempotency_key:String, pub arrival_time:Option<i64>,
    pub arrival_delay:Option<i64>, pub stop_relationship:String,
}
#[derive(Serialize,Default,Clone)]
pub(crate) struct Counts { stale:u64, duplicate:u64 }
#[derive(Serialize,Clone)]
#[serde(rename_all="camelCase")]
pub struct State {
    stop_sequence:i64, scheduled_arrival_at:i64, renfe_arrival_at:Option<i64>,
    provided_delay:Option<i64>, derived_delay:Option<i64>, discrepancy:Option<i64>,
    first_presence_at:Option<i64>, selected_delay:Option<i64>,
    selected_delay_source:Option<&'static str>, status:&'static str,
    first_captured_at:Option<i64>, selected_captured_at:Option<i64>,
    selected_source_at:Option<i64>, selected_idempotency_key:Option<String>,
    stop_relationship:String, selected_signature:Option<String>,
    #[serde(skip)] signature:Option<(Option<i64>,Option<i64>,String)>,
}
impl State{
    pub(crate) fn empty(seq:i64,scheduled:i64)->Self{
        Self{stop_sequence:seq,scheduled_arrival_at:scheduled,renfe_arrival_at:None,
            provided_delay:None,derived_delay:None,discrepancy:None,first_presence_at:None,
            selected_delay:None,selected_delay_source:None,status:"pending",
            first_captured_at:None,selected_captured_at:None,selected_source_at:None,
            selected_idempotency_key:None,stop_relationship:"SCHEDULED".into(),selected_signature:None,signature:None}
    }
    pub(crate) fn materialize_signature(&mut self){ self.selected_signature=self.signature.as_ref().map(|signature|serde_json::to_string(signature).unwrap()); }
    pub(crate) fn apply(&mut self,e:&Evidence,counts:&mut Counts){
        self.first_captured_at.get_or_insert(e.captured_at);
        let source=e.source_timestamp.map(|n|n*1000);
        let instant=source.unwrap_or(e.captured_at);
        match e.classification{
            Classification::ObservedPresence=>{
                if self.first_presence_at.map_or(true,|old|instant<old){self.first_presence_at=Some(instant);}
                if self.status!="skipped"&&self.status!="canceled"{self.status="observed_presence";}
            },
            Classification::StopSkipped=>{self.status="skipped";self.stop_relationship=e.stop_relationship.clone();},
            Classification::TripCancellation=>{},
            Classification::ReportedPrediction=>{
                let signature=(e.arrival_time,e.arrival_delay,e.stop_relationship.as_str());
                if self.signature.as_ref().is_some_and(|s| (s.0,s.1,s.2.as_str())==signature){counts.duplicate+=1;return;}
                if self.selected_source_at.or(self.selected_captured_at).is_some_and(|p|instant<=p){counts.stale+=1;return;}
                self.signature=Some((signature.0,signature.1,signature.2.to_owned()));
                self.renfe_arrival_at=e.arrival_time.map(|n|n*1000);
                self.provided_delay=e.arrival_delay;
                self.derived_delay=self.renfe_arrival_at.map(|n|(n-self.scheduled_arrival_at)/1000);
                self.discrepancy=self.provided_delay.zip(self.derived_delay).map(|(p,d)|p-d);
                self.selected_delay=self.derived_delay.or(self.provided_delay);
                self.selected_delay_source=if self.derived_delay.is_some(){Some("arrival_time")}else if self.provided_delay.is_some(){Some("provided_delay")}else{None};
                self.selected_captured_at=Some(e.captured_at);self.selected_source_at=source;
                self.selected_idempotency_key=Some(e.idempotency_key.clone());self.stop_relationship=e.stop_relationship.clone();
                if self.status=="pending"{self.status="reported_only";}
            }
        }
    }
}
#[derive(Serialize)]
pub struct JourneyResult{states:Vec<State>,counts:Counts,unresolved:u64,lifecycle:Option<&'static str>}
pub fn run(f:&Fixture)->Vec<JourneyResult>{
    f.journeys.iter().map(|j|{
        let mut states:BTreeMap<i64,State>=j.stops.iter().map(|&(seq,at)|(seq,State::empty(seq,at))).collect();
        let mut counts=Counts::default();let mut unresolved=0;let mut canceled=false;
        for e in &j.evidence{
            if matches!(e.classification,Classification::TripCancellation){canceled=true;continue;}
            let Some(seq)=e.stop_sequence else{continue};
            if let Some(s)=states.get_mut(&seq){s.apply(e,&mut counts);}else{unresolved+=1;}
        }
        let lifecycle=if canceled{
            let cutoff=states.values().filter(|s|s.first_presence_at.is_some()).map(|s|s.stop_sequence).max();
            for s in states.values_mut(){
                if cutoff.map_or(true,|c|s.stop_sequence>c){s.status="canceled";s.selected_delay=None;s.selected_delay_source=None;}
                else if s.status=="pending"{s.status="missing_evidence";}
            }
            Some(if cutoff.is_none(){"canceled"}else{"partially_canceled"})
        }else{None};
        let states=states.into_values().map(|mut s|{s.materialize_signature();s}).collect();
        JourneyResult{states,counts,unresolved,lifecycle}
    }).collect()
}
