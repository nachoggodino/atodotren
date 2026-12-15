//! Durable Telegram state, owned by the reporting login. No schema changes.
//! Prepared statements are cached per connection; polling and maintenance
//! can each own a bounded session without a large general-purpose pool.
use postgres::{Client, Row, Statement, types::ToSql};
use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;
#[cfg(not(feature="production-candidate"))]
use {postgres::{Config, NoTls, config::Host}, serde_json::json, std::time::Duration};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
const LOCK: &str = "SELECT pg_try_advisory_lock(hashtextextended('atodotren:telegram-long-poll',0))";
#[cfg(not(feature="production-candidate"))]
const UNLOCK: &str = "SELECT pg_advisory_unlock(hashtextextended('atodotren:telegram-long-poll',0))";
const OFFSET: &str = "SELECT next_update_id FROM operations.telegram_checkpoint WHERE singleton";
const CONFIRM: &str = "UPDATE operations.telegram_checkpoint SET next_update_id=GREATEST(next_update_id,$1::bigint+1),updated_at=clock_timestamp() WHERE singleton";
const DELIVERY: &str = "SELECT delivered_at IS NOT NULL,attempt_count,floor(extract(epoch FROM last_attempt_at)*1000)::bigint,telegram_message_id,failure_class FROM operations.telegram_delivery WHERE delivery_key=$1";
const DELIVERY_UPDATE: &str = "SELECT delivered_at IS NOT NULL,attempt_count,floor(extract(epoch FROM last_attempt_at)*1000)::bigint,telegram_message_id,failure_class FROM operations.telegram_delivery WHERE source_update_id=$1";
const RESERVE: &str = "INSERT INTO operations.telegram_delivery (delivery_key,delivery_type,source_update_id,service_date,report_version,attempt_count,first_attempt_at,last_attempt_at,expires_at)
 VALUES ($1,$2,$3,$4::text::date,$5,1,clock_timestamp(),clock_timestamp(),clock_timestamp()+make_interval(days=>$6))
 ON CONFLICT(delivery_key) DO UPDATE SET
 attempt_count=CASE WHEN operations.telegram_delivery.delivered_at IS NULL THEN operations.telegram_delivery.attempt_count+1 ELSE operations.telegram_delivery.attempt_count END,
 last_attempt_at=CASE WHEN operations.telegram_delivery.delivered_at IS NULL THEN clock_timestamp() ELSE operations.telegram_delivery.last_attempt_at END,
 failure_class=CASE WHEN operations.telegram_delivery.delivered_at IS NULL THEN NULL ELSE operations.telegram_delivery.failure_class END
 RETURNING delivered_at IS NOT NULL,attempt_count,floor(extract(epoch FROM last_attempt_at)*1000)::bigint,telegram_message_id,failure_class";
const DELIVERED: &str = "UPDATE operations.telegram_delivery SET delivered_at=COALESCE(delivered_at,clock_timestamp()),telegram_message_id=COALESCE(telegram_message_id,$2),failure_class=NULL WHERE delivery_key=$1";
const FAILED: &str = "UPDATE operations.telegram_delivery SET failure_class=$2 WHERE delivery_key=$1 AND delivered_at IS NULL";
const CALLBACK_INSERT: &str = "INSERT INTO operations.telegram_callback(callback_id,entity_kind,callback_action,entity_id,report_date,expires_at)
 VALUES ($1,$2,$3,$4,$5::text::date,clock_timestamp()+($6::bigint*interval '1 millisecond'))";
const CALLBACK_READ: &str = "SELECT entity_kind,callback_action,entity_id,report_date::text FROM operations.telegram_callback WHERE callback_id=$1 AND expires_at>clock_timestamp() LIMIT 1";
const SAMPLE: &str = "INSERT INTO operations.telegram_resource_sample(sampled_at,database_bytes,spool_bytes,cpu_ratio,memory_ratio,disk_free_ratio)
 SELECT to_timestamp($1::bigint::double precision/1000),$2,$3,$4,$5,$6 WHERE NOT EXISTS(
 SELECT 1 FROM operations.telegram_resource_sample WHERE sampled_at>to_timestamp($1::bigint::double precision/1000)-interval '1 hour')
 ON CONFLICT DO NOTHING RETURNING sampled_at::text";
const PRUNE: &str = "SELECT operations.telegram_prune_state(clock_timestamp())::text";

#[derive(Debug, Serialize)]
#[serde(rename_all="camelCase")]
pub struct DeliveryRecord {
    pub delivered: bool,
    pub attempts: i32,
    pub last_attempt_at_ms: Option<i64>,
    pub message_id: Option<i64>,
    pub failure_class: Option<String>,
}
impl DeliveryRecord {
    fn from_row(row:Row)->Result<Self> {
        Ok(Self{delivered:row.try_get(0)?,attempts:row.try_get(1)?,
            last_attempt_at_ms:row.try_get(2)?,message_id:row.try_get(3)?,failure_class:row.try_get(4)?})
    }
}
#[derive(Debug, Serialize)]
#[serde(rename_all="camelCase")]
pub struct CallbackTarget {
    pub kind:String, pub action:String, pub entity_id:String, pub report_date:Option<String>,
}
#[derive(Default)]
pub struct ResourceSample {
    pub database_bytes:Option<i64>,pub spool_bytes:Option<i64>,
    pub cpu_ratio:Option<f64>,pub memory_ratio:Option<f64>,pub disk_free_ratio:Option<f64>,
}
fn safe_identifier(s:&str,min:usize,max:usize,extra:&[u8])->bool {
    (min..=max).contains(&s.len())&&s.bytes().all(|b|b.is_ascii_alphanumeric()||extra.contains(&b))
}
fn callback_id()->Result<String> {
    // Same 96 bits of OS-provided entropy as Node randomBytes(12).
    // No new dependency; rustls already owns the platform CSPRNG.
    let mut bytes=[0u8;12];
    rustls::crypto::ring::default_provider().secure_random.fill(&mut bytes).map_err(|_|"callback entropy unavailable")?;
    const ALPHABET:&[u8]=b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut result=String::with_capacity(16);
    for chunk in bytes.chunks_exact(3) {
        let n=(u32::from(chunk[0])<<16)|(u32::from(chunk[1])<<8)|u32::from(chunk[2]);
        for shift in [18,12,6,0] {result.push(ALPHABET[((n>>shift)&63)as usize] as char);}
    }
    Ok(result)
}
pub struct Store {
    client:Client,
    prepared:HashMap<&'static str,Statement>,
    report_version:String,
    retention_days:i32,
    callback_ttl_ms:i64,
    owns_lock:bool,
}
impl Store {
    pub fn new(client:Client,report_version:String,retention_days:i32,callback_ttl_ms:i64)->Result<Self>{
        if !safe_identifier(&report_version,1,40,b"_.-")||report_version.bytes().any(|b|b.is_ascii_uppercase())
            || !(7..=180).contains(&retention_days)||!(60_000..=3_600_000).contains(&callback_ttl_ms) {
            return Err("invalid Telegram durable state configuration".into());
        }
        Ok(Self{client,prepared:HashMap::new(),report_version,retention_days,callback_ttl_ms,owns_lock:false})
    }
    fn statement(&mut self,sql:&'static str)->Result<Statement>{
        if let Some(stmt)=self.prepared.get(sql){return Ok(stmt.clone());}
        let stmt=self.client.prepare(sql)?;
        self.prepared.insert(sql,stmt.clone());
        Ok(stmt)
    }
    fn query(&mut self,sql:&'static str,params:&[&(dyn ToSql+Sync)])->Result<Vec<Row>>{
        let stmt=self.statement(sql)?;
        Ok(self.client.query(&stmt,params)?)
    }
    fn execute(&mut self,sql:&'static str,params:&[&(dyn ToSql+Sync)])->Result<u64>{
        let stmt=self.statement(sql)?;
        Ok(self.client.execute(&stmt,params)?)
    }
    pub(super) fn report_rows(&mut self,sql:&'static str,params:&[&(dyn ToSql+Sync)])->Result<Vec<Value>>{
        self.query(sql,params)?.into_iter().map(|r|{
            let text:String=r.try_get(0)?;
            Ok(serde_json::from_str(&text)?)
        }).collect()
    }
    pub fn acquire_lock(&mut self)->Result<bool>{
        if self.owns_lock{return Ok(true);}
        self.owns_lock=self.client.query_one(LOCK,&[])?.try_get(0)?;
        Ok(self.owns_lock)
    }
    #[cfg(not(feature="production-candidate"))]
    pub fn release_lock(&mut self)->Result<()> {
        if self.owns_lock {
            self.client.query_one(UNLOCK,&[])?;
            self.owns_lock=false;
        }
        Ok(())
    }
    pub fn next_update_id(&mut self)->Result<i64>{
        let rows=self.query(OFFSET,&[])?;
        Ok(rows.first().map(|r|r.try_get::<_,i64>(0)).transpose()?.unwrap_or(0))
    }
    pub fn confirm_update(&mut self,id:i64)->Result<()>{
        if !(0..9_007_199_254_740_991).contains(&id){return Err("invalid Telegram update id".into());}
        self.execute(CONFIRM,&[&id])?;
        Ok(())
    }
    pub fn delivery(&mut self,key:&str)->Result<Option<DeliveryRecord>>{
        self.query(DELIVERY,&[&key])?.into_iter().next().map(DeliveryRecord::from_row).transpose()
    }
    pub fn delivery_for_update(&mut self,id:i64)->Result<Option<DeliveryRecord>>{
        self.query(DELIVERY_UPDATE,&[&id])?.into_iter().next().map(DeliveryRecord::from_row).transpose()
    }
    pub fn reserve(&mut self,key:&str,kind:&str,id:Option<i64>,date:Option<&str>)->Result<DeliveryRecord>{
        let stmt=self.statement(RESERVE)?;
        let row=self.client.query_one(&stmt,&[&key,&kind,&id,&date,&self.report_version,&self.retention_days])?;
        DeliveryRecord::from_row(row)
    }
    pub fn mark_delivered(&mut self,key:&str,id:i64)->Result<()>{
        if !(1..=9_007_199_254_740_991).contains(&id){return Err("invalid Telegram message id".into());}
        self.execute(DELIVERED,&[&key,&id])?;
        Ok(())
    }
    pub fn mark_failed(&mut self,key:&str,kind:&str)->Result<()>{
        let bounded=if safe_identifier(kind,1,64,b"_.-"){kind}else{"DeliveryError"};
        self.execute(FAILED,&[&key,&bounded])?;
        Ok(())
    }
    pub fn create_callback(&mut self,target:&CallbackTarget)->Result<String>{
        let id=callback_id()?;
        let stmt=self.statement(CALLBACK_INSERT)?;
        self.client.execute(&stmt,&[&id,&target.kind,&target.action,&target.entity_id,&target.report_date,&self.callback_ttl_ms])?;
        Ok(id)
    }
    pub fn read_callback(&mut self,id:&str)->Result<Option<CallbackTarget>>{
        if !safe_identifier(id,8,48,b"_-"){return Ok(None);}
        let row=self.query(CALLBACK_READ,&[&id])?.into_iter().next();
        row.map(|r|Ok(CallbackTarget{kind:r.try_get(0)?,action:r.try_get(1)?,entity_id:r.try_get(2)?,report_date:r.try_get(3)?})).transpose()
    }
    pub fn record_sample(&mut self,at_ms:i64,s:&ResourceSample)->Result<bool>{
        if s.database_bytes.is_none()&&s.spool_bytes.is_none()&&s.cpu_ratio.is_none()&&s.memory_ratio.is_none()&&s.disk_free_ratio.is_none(){return Ok(false);}
        let rows=self.query(SAMPLE,&[&at_ms,&s.database_bytes,&s.spool_bytes,&s.cpu_ratio,&s.memory_ratio,&s.disk_free_ratio])?;
        Ok(rows.len()==1)
    }
    pub fn prune(&mut self)->Result<Value>{
        let rows=self.query(PRUNE,&[])?;
        let raw:String=rows.first().ok_or("missing prune result")?.try_get(0)?;
        Ok(serde_json::from_str(&raw)?)
    }
}
#[cfg(not(feature="production-candidate"))]
pub(super) fn connect_local()->Result<Store>{
    let url=std::env::var("TEST_TELEGRAM_DATABASE_URL").map_err(|_|"missing disposable Telegram database")?;
    let mut cfg:Config=url.parse().map_err(|_|"invalid disposable Telegram database")?;
    if !matches!(cfg.get_dbname(),Some("atodotren_audit"|"atodotren_transfer"))||cfg.get_user()!=Some("atodotren_telegram")||
        !matches!(cfg.get_hosts(),[Host::Tcp(h)] if h=="127.0.0.1")||
        cfg.get_hostaddrs().iter().any(|a|!a.is_loopback()) {
        return Err("refusing non-disposable Telegram database".into());
    }
    cfg.ssl_mode(postgres::config::SslMode::Disable).connect_timeout(Duration::from_secs(3)).application_name("native-telegram-state-audit");
    crate::db_connection::telegram_startup_timeout(&mut cfg,5000)?;
    let client=cfg.connect(NoTls).map_err(|_|"disposable Telegram database unavailable")?;
    Store::new(client,"pilot-v1".into(),45,60_000)
}
#[cfg(not(feature="production-candidate"))]
pub fn run(f:&Value)->Result<Value>{
    let mut state=connect_local()?;
    let mut out=Vec::new();
    for a in f["actions"].as_array().ok_or("actions")? {
        let key=a["key"].as_str().unwrap_or("");
        let id=a["id"].as_i64();
        let value=match a["op"].as_str(){
            Some("lock")=>json!(state.acquire_lock()?),
            Some("competingLock")=>{let mut other=connect_local()?;json!(other.acquire_lock()?)},
            Some("unlock")=>{state.release_lock()?;Value::Null},
            Some("statementTimeout")=>json!(state.client.query_one("SHOW statement_timeout",&[])?.try_get::<_,String>(0)?),
            Some("offset")=>json!(state.next_update_id()?),
            Some("confirm")=>{state.confirm_update(id.ok_or("update id")?)?;Value::Null},
            Some("reserve")=>json!(state.reserve(key,a["kind"].as_str().ok_or("kind")?,id,a["date"].as_str())?),
            Some("delivery")=>json!(state.delivery(key)?),
            Some("deliveryForUpdate")=>json!(state.delivery_for_update(id.ok_or("update id")?)?),
            Some("delivered")=>{state.mark_delivered(key,id.ok_or("message id")?)?;Value::Null},
            Some("failed")=>{state.mark_failed(key,a["failure"].as_str().ok_or("failure")?)?;Value::Null},
            Some("createCallback")=>json!(state.create_callback(&CallbackTarget{
                kind:a["kind"].as_str().ok_or("kind")?.into(),action:a["action"].as_str().ok_or("action")?.into(),
                entity_id:a["entityId"].as_str().ok_or("entity id")?.into(),report_date:a["date"].as_str().map(str::to_owned)})?),
            Some("readCallback")=>json!(state.read_callback(a["callbackId"].as_str().ok_or("callback id")?)?),
            Some("sample")=>json!(state.record_sample(a["atMs"].as_i64().ok_or("sample time")?,&ResourceSample{
                database_bytes:a["databaseBytes"].as_i64(),spool_bytes:a["spoolBytes"].as_i64(),cpu_ratio:a["cpuRatio"].as_f64(),
                memory_ratio:a["memoryRatio"].as_f64(),disk_free_ratio:a["diskFreeRatio"].as_f64()})?),
            Some("prune")=>state.prune()?,
            _=>return Err("unknown Telegram state fixture action".into())
        };
        out.push(value);
    }
    // A real process exit releases the session lock, even without explicit unlock.
    Ok(json!(out))
}
