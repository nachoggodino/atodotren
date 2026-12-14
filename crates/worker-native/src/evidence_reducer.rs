use serde::{Deserialize,Serialize};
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
