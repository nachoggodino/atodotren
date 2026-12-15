//! Pure Telegram delivery, authorization and Madrid digest policy.
use super::transport::Failure;
use chrono::{DateTime, Utc, Timelike};
use chrono_tz::Europe::Madrid;
use serde_json::Value;

pub const MAX_ATTEMPTS:u32=8;
const MAX_DELAY:u64=300_000;

pub fn delivery_delay(attempts:u32)->u64 {
    (5_000_u64 << attempts.saturating_sub(1).min(6)).min(MAX_DELAY)
}
pub fn abandoned(delivered:bool,attempts:u32,failure:Option<&str>)->bool {
    !delivered && (attempts>=MAX_ATTEMPTS || failure.is_some_and(|f|f.starts_with("Permanent.")))
}
pub fn retry_wait(delivered:bool,attempts:u32,last_attempt_ms:Option<i64>,failure:Option<&str>,now_ms:i64)->Option<u64> {
    if delivered || abandoned(delivered,attempts,failure){return None;}
    Some(last_attempt_ms.map_or(0,|at| {
        (delivery_delay(attempts) as i64).saturating_sub(now_ms.saturating_sub(at)).max(0) as u64
    }))
}
pub fn classify(error:&Failure,attempts:u32)->(bool,u64,String) {
    let permanent=matches!(error,Failure::Range|Failure::Configuration) ||
        error.status().is_some_and(|s|(400..500).contains(&s)&&s!=408&&s!=429);
    let abandon=permanent||attempts>=MAX_ATTEMPTS;
    let delay=delivery_delay(attempts).max(error.retry_after().unwrap_or(0).saturating_mul(1000)).min(MAX_DELAY);
    (abandon,delay,format!("{}{}",if abandon{"Permanent."}else{""},error.name()))
}
#[derive(Default)]
pub struct PollBackoff{failures:u32}
impl PollBackoff {
    pub fn success(&mut self)->u32 {std::mem::take(&mut self.failures)}
    pub fn failure(&mut self,error:&Failure,jitter:f64)->u64 {
        self.failures=self.failures.saturating_add(1);
        let exponential=(1_000_u64<<self.failures.saturating_sub(1).min(10)).min(30_000);
        let jitter=(exponential as f64*0.20*jitter.clamp(0.0,1.0)).floor() as u64;
        (exponential+jitter).max(error.retry_after().unwrap_or(0).saturating_mul(1000)).min(MAX_DELAY)
    }
}
fn number_matches(value:&Value,expected:&str)->bool {
    value.as_i64().is_some_and(|n|n.unsigned_abs()<=9_007_199_254_740_991&&n.to_string()==expected)
}
pub fn authorized(update:&Value,user:&str,chat:&str)->bool {
    let message=update.get("message").filter(|v|!v.is_null()).unwrap_or(&update["callback_query"]["message"]);
    let from=update["message"].get("from").filter(|v|!v.is_null()).unwrap_or(&update["callback_query"]["from"]);
    message["chat"]["type"]=="private"&&number_matches(&message["chat"]["id"],chat)&&number_matches(&from["id"],user)
}
pub fn madrid_minute(now:DateTime<Utc>)->u32 {
    let local=now.with_timezone(&Madrid);
    local.hour()*60+local.minute()
}
pub fn ready_by_cutoff(finalized:Option<DateTime<Utc>>,service_date:chrono::NaiveDate,blocked:u32)->bool {
    finalized.is_some_and(|at|{
        let date=at.with_timezone(&Madrid).date_naive();
        date<service_date||(date==service_date&&madrid_minute(at)<blocked)
    })
}
pub fn digest(now:DateTime<Utc>,finalized:bool,ready:u32,target:u32,blocked:u32)->&'static str {
    let minute=madrid_minute(now);
    if minute<ready{"before-readiness"}else if minute<target{"waiting-target"}
    else if finalized{"normal"}else if minute<blocked{"waiting-finalization"}else{"provisional"}
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    fn at(s:&str)->DateTime<Utc>{DateTime::parse_from_rfc3339(s).unwrap().with_timezone(&Utc)}
    fn api(status:u16,retry_after:Option<u64>)->Failure{Failure::Api{status,error_code:Some(status as i64),retry_after}}
    #[test]
    fn retry_and_backoff_contract(){
        assert_eq!((1..=8).map(delivery_delay).collect::<Vec<_>>(),[5000,10000,20000,40000,80000,160000,300000,300000]);
        assert_eq!(classify(&api(429,Some(7)),1),(false,7000,"TelegramApiError".into()));
        assert_eq!(classify(&api(403,None),1),(true,5000,"Permanent.TelegramApiError".into()));
        assert_eq!(classify(&api(408,None),1).0,false);
        assert!(classify(&Failure::Network,8).0);
        assert!(classify(&Failure::Range,1).0);
        assert_eq!(retry_wait(false,2,Some(1000),Some("TypeError"),3000),Some(8000));
        assert_eq!(retry_wait(true,1,None,None,0),None);
        assert_eq!(retry_wait(false,8,None,None,0),None);
        assert_eq!(retry_wait(false,1,None,Some("Permanent.TelegramApiError"),0),None);
        let mut poll=PollBackoff::default();
        assert_eq!(poll.failure(&Failure::Network,0.0),1000);
        assert_eq!(poll.failure(&Failure::Network,0.0),2000);
        assert_eq!(poll.success(),2);
        assert_eq!(poll.failure(&Failure::Network,0.0),1000);
        assert_eq!(poll.failure(&api(429,Some(7)),0.0),7000);
        for _ in 0..20 {poll.failure(&Failure::Network,1.0);}
        assert_eq!(poll.failure(&Failure::Network,1.0),36000);
        assert_eq!(poll.failure(&api(429,Some(u64::MAX)),0.0),300000);
    }
    #[test]
    fn exact_private_chat_and_callback_authorization(){
        let message=json!({"message":{"chat":{"type":"private","id":202},"from":{"id":101}}});
        assert!(authorized(&message,"101","202"));
        assert!(!authorized(&message,"102","202"));
        assert!(!authorized(&message,"101","203"));
        assert!(!authorized(&json!({"message":{"chat":{"type":"group","id":202},"from":{"id":101}}}),"101","202"));
        assert!(authorized(&json!({"callback_query":{"from":{"id":101},"message":{"chat":{"type":"private","id":202},"from":{"id":999}}}}),"101","202"));
        assert!(!authorized(&json!({"callback_query":{"from":{"id":101}}}),"101","202"));
        assert!(!authorized(&json!({"message":{"chat":{"type":"private","id":"202"},"from":{"id":101}}}),"101","202"));
    }
    #[test]
    fn madrid_digest_across_dst_and_cutoff(){
        let spring=at("2026-03-29T02:30:00Z");
        assert_eq!(madrid_minute(spring),270);
        assert_eq!(digest(spring,true,240,300,390),"waiting-target");
        assert_eq!(digest(at("2026-03-29T02:00:00Z"),true,241,300,390),"before-readiness");
        assert_eq!(digest(at("2026-03-29T03:30:00Z"),true,240,300,390),"normal");
        assert_eq!(digest(at("2026-03-29T03:30:00Z"),false,240,300,390),"waiting-finalization");
        assert_eq!(digest(at("2026-03-29T04:30:00Z"),false,240,300,390),"provisional");
        assert_eq!(madrid_minute(at("2026-10-25T04:30:00Z")),330);
        let date=chrono::NaiveDate::from_ymd_opt(2026,3,29).unwrap();
        assert!(ready_by_cutoff(Some(at("2026-03-29T04:29:59Z")),date,390));
        assert!(!ready_by_cutoff(Some(at("2026-03-29T04:30:00Z")),date,390));
        assert!(!ready_by_cutoff(None,date,390));
    }
}
