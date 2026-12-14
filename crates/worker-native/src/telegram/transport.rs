//! Native Telegram transport. No automatic retries of non-idempotent sends.
//! Until the complete daemon is validated this module is linked only in the audit binary.
use reqwest::{blocking::Client, Url};
use serde_json::{json, Value};
use std::{io::Read, time::Duration};

const MAX_RESPONSE: u64 = 2 * 1024 * 1024;
const TEXT_LIMIT: usize = 4_000;
pub type Result<T> = std::result::Result<T, Failure>;

#[derive(Debug, Clone)]
pub enum Failure {
    Api { status: u16, error_code: Option<i64>, retry_after: Option<u64> },
    Network,
    Range,
    Webhook,
    Configuration,
    ResponseLimit,
}
impl Failure {
    pub fn name(&self) -> &'static str {
        match self {
            Self::Api { .. } => "TelegramApiError",
            Self::Network => "TypeError",
            Self::Range => "RangeError",
            Self::Webhook => "TelegramWebhookConflictError",
            Self::Configuration => "TelegramConfigurationError",
            Self::ResponseLimit => "TelegramResponseLimitError",
        }
    }
    pub fn status(&self) -> Option<u16> {
        match self { Self::Api { status, .. } => Some(*status), _ => None }
    }
    pub fn retry_after(&self) -> Option<u64> {
        match self { Self::Api { retry_after, .. } => *retry_after, _ => None }
    }
    pub fn audit_value(&self) -> Value {
        let code = match self { Self::Api { error_code, .. } => *error_code, _ => None };
        json!({"name":self.name(),"status":self.status(),"errorCode":code,"retryAfterSeconds":self.retry_after()})
    }
}
pub struct BotApi { client: Client, base: Url, token: String }
fn clean_base(url: &Url, audit: bool) -> bool {
    if !url.username().is_empty() || url.password().is_some() ||
       url.query().is_some() || url.fragment().is_some() || url.path() != "/" { return false; }
    if audit { url.scheme() == "http" && url.host_str() == Some("127.0.0.1") }
    else { url.scheme() == "https" && url.host_str() == Some("api.telegram.org") &&
           url.port_or_known_default() == Some(443) }
}
impl BotApi {
    pub fn new(base: &str, token: &str, audit: bool) -> Result<Self> {
        let base = Url::parse(base).map_err(|_| Failure::Configuration)?;
        if !clean_base(&base, audit) || token.is_empty() || token.len() > 256 ||
           !token.bytes().all(|c| c.is_ascii_alphanumeric() || matches!(c,b':'|b'_'|b'-')) {
            return Err(Failure::Configuration);
        }
        let client = Client::builder().no_proxy().timeout(Duration::from_secs(60))
            .connect_timeout(Duration::from_secs(10))
            .redirect(reqwest::redirect::Policy::none())
            .build().map_err(|_| Failure::Configuration)?;
        Ok(Self {client,base,token:token.to_owned()})
    }
    fn call(&self, method: &str, body: Value) -> Result<Value> {
        let mut url = self.base.clone();
        url.path_segments_mut().map_err(|_| Failure::Configuration)?
            .clear().push(&format!("bot{}", self.token)).push(method);
        let response = self.client.post(url).header("content-type","application/json")
            .body(serde_json::to_vec(&body).map_err(|_|Failure::Configuration)?)
            .send().map_err(|_|Failure::Network)?;
        let status = response.status().as_u16();
        // Never expose reqwest errors (which may contain the token-bearing URL),
        // Telegram descriptions, raw responses or untrusted message text in errors.
        if response.content_length().is_some_and(|n|n>MAX_RESPONSE) {
            return Err(Failure::ResponseLimit);
        }
        let mut bytes=Vec::new();
        response.take(MAX_RESPONSE+1).read_to_end(&mut bytes).map_err(|_|Failure::Network)?;
        if bytes.len() as u64>MAX_RESPONSE {return Err(Failure::ResponseLimit);}
        let payload:Value=serde_json::from_slice(&bytes).unwrap_or(Value::Null);
        if (200..300).contains(&status) && payload["ok"]==true {
            if let Some(result)=payload.get("result") {return Ok(result.clone());}
        }
        Err(Failure::Api {
            status,
            error_code:payload["error_code"].as_i64().filter(|n|n.unsigned_abs()<=9_007_199_254_740_991),
            retry_after:payload["parameters"]["retry_after"].as_u64().filter(|&n|n>0&&n<=9_007_199_254_740_991),
        })
    }
    pub fn assert_long_polling_available(&self)->Result<()> {
        let info=self.call("getWebhookInfo",json!({}))?;
        if info["url"]!= "" {return Err(Failure::Webhook);}
        Ok(())
    }
    pub fn register_commands(&self,chat_id:&str)->Result<()> {
        self.call("deleteMyCommands",json!({"scope":{"type":"default"}}))?;
        let commands=[
            ("status","Current ingestion and incident status"),
            ("daily","Daily functional and technical summary"),
            ("line","One line summary"),("station","One station summary"),
            ("trains","Active trains on a line"),("train","Current or recent train status"),
            ("incidents","Open and recent incident episodes"),("resources","Resource and storage status"),
            ("pilot","Evidence pilot progress"),("help","Command syntax and examples")
        ].map(|(command,description)|json!({"command":command,"description":description}));
        self.call("setMyCommands",json!({"scope":{"type":"chat","chat_id":chat_id},"commands":commands}))?;
        Ok(())
    }
    pub fn get_updates(&self,offset:i64,timeout:u64)->Result<Value> {
        if offset<0 || !(1..=50).contains(&timeout) {return Err(Failure::Range);}
        let updates=self.call("getUpdates",json!({"offset":offset,"limit":50,"timeout":timeout,
            "allowed_updates":["message","callback_query"]}))?;
        if !updates.as_array().is_some_and(|a|a.len()<=50) {
            return Err(Failure::Api{status:200,error_code:None,retry_after:None});
        }
        Ok(updates)
    }
    pub fn send_message(&self,chat_id:&str,text:&str,options:&Value)->Result<Value> {
        // JavaScript length counts UTF-16 code units; keep the exact existing limit.
        if text.encode_utf16().count()>TEXT_LIMIT {return Err(Failure::Range);}
        let mut body=json!({"chat_id":chat_id,"text":text,"disable_notification":options["disableNotification"].as_bool().unwrap_or(false)});
        if let Some(mode)=options.get("parseMode") {
            if mode!="HTML" {return Err(Failure::Configuration);}
            body["parse_mode"]=mode.clone();
        }
        if let Some(buttons)=options.get("buttons") {body["reply_markup"]=json!({"inline_keyboard":buttons});}
        let result=self.call("sendMessage",body)?;
        if !result["message_id"].as_i64().is_some_and(|n|n>0&&n<=9_007_199_254_740_991) {
            return Err(Failure::Api{status:200,error_code:None,retry_after:None});
        }
        Ok(result)
    }
    pub fn answer_callback_query(&self,id:&str)->Result<()> {
        self.call("answerCallbackQuery",json!({"callback_query_id":id}))?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn endpoint_policy_is_fail_closed() {
        for url in ["https://api.telegram.org/evil","https://api.telegram.org.example.invalid",
            "https://api.telegram.org:444","https://user:pass@api.telegram.org","https://api.telegram.org?x=y",
            "http://api.telegram.org","http://127.0.0.1:8080"] {
            assert!(!clean_base(&Url::parse(url).unwrap(),false));
        }
        assert!(clean_base(&Url::parse("https://api.telegram.org").unwrap(),false));
        assert!(clean_base(&Url::parse("http://127.0.0.1:8080").unwrap(),true));
        assert!(!clean_base(&Url::parse("https://api.telegram.org").unwrap(),true));
    }
}
