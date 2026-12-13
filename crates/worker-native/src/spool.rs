//! SQLite spool compatible with the existing pending_operation schema.
//! Single owner only. Do not run both worker runtimes against the same path.
use rusqlite::{Connection, OptionalExtension, params};
use serde::Serialize;
use serde_json::{Value,json};
use std::{collections::BTreeMap, fs, path::{Path,PathBuf}, time::{Duration,SystemTime,UNIX_EPOCH}};
type Result<T> = std::result::Result<T,Box<dyn std::error::Error>>;
const MAX_BYTES:u64=10*1024*1024*1024;
const MAX_BACKLOG:i64=48*60*60*1000;
const SCHEMA:&str="PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS pending_operation(sequence INTEGER PRIMARY KEY AUTOINCREMENT,idempotency_key TEXT NOT NULL UNIQUE,captured_at_ms INTEGER NOT NULL,enqueued_at_ms INTEGER NOT NULL,priority INTEGER NOT NULL,operation_count INTEGER NOT NULL,vehicle_count INTEGER NOT NULL,logical_bytes INTEGER NOT NULL,payload TEXT NOT NULL) STRICT;
CREATE INDEX IF NOT EXISTS pending_operation_order_idx ON pending_operation(sequence);
CREATE INDEX IF NOT EXISTS pending_operation_age_idx ON pending_operation(captured_at_ms);
CREATE TABLE IF NOT EXISTS dropped_operation(reason TEXT PRIMARY KEY,dropped_count INTEGER NOT NULL DEFAULT 0,updated_at_ms INTEGER NOT NULL) STRICT;";
fn now()->i64 {SystemTime::now().duration_since(UNIX_EPOCH).expect("system clock").as_millis() as i64}
#[derive(Serialize)]
#[serde(rename_all="camelCase")]
pub struct Enqueue {pub stored:bool,pub duplicate:bool,pub dropped_vehicle_positions:i64,pub dropped_other:i64}
#[derive(Serialize)]
#[serde(rename_all="camelCase")]
pub struct Stats {pub pending_count:i64,pub pending_operations:i64,pub size_bytes:u64,pub dropped_count:i64,pub dropped_by_reason:BTreeMap<String,i64>}
pub struct Spool { db:Connection,path:PathBuf,max_bytes:u64,max_backlog:i64 }
fn record_drop(db:&Connection,reason:&str,count:i64,at:i64)->Result<()> {
    if count>0 {db.execute("INSERT INTO dropped_operation(reason,dropped_count,updated_at_ms) VALUES(?,?,?) ON CONFLICT(reason) DO UPDATE SET dropped_count=dropped_operation.dropped_count+excluded.dropped_count,updated_at_ms=excluded.updated_at_ms",params![reason,count,at])?;}
    Ok(())
}
fn operations(v:&Value)->&[Value] {v["batch"]["operations"].as_array().map(Vec::as_slice).unwrap_or(&[])}
impl Spool {
    pub fn open(path:&Path,max_bytes:u64,max_backlog:i64)->Result<Self>{
        if max_bytes==0||max_bytes>MAX_BYTES||max_backlog<=0||max_backlog>MAX_BACKLOG{return Err("invalid spool limits".into())}
        if let Some(parent)=path.parent().filter(|p|!p.as_os_str().is_empty()){{
            #[cfg(unix)] { use std::os::unix::fs::DirBuilderExt; fs::DirBuilder::new().recursive(true).mode(0o700).create(parent)?; }
            #[cfg(not(unix))] fs::create_dir_all(parent)?;
        }}
        let db=Connection::open(path)?;
        db.busy_timeout(Duration::from_secs(5))?;
        db.execute_batch(SCHEMA)?;
        let mut s=Self{db,path:path.to_owned(),max_bytes,max_backlog};
        s.purge_expired(now())?;
        Ok(s)
    }
    fn checkpoint(&self)->Result<()> {self.db.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)")?;Ok(())}
    pub fn size_bytes(&self)->Result<u64>{
        let mut sum=0;
        for suffix in ["","-wal","-shm"] {
            let mut p=self.path.as_os_str().to_os_string();p.push(suffix);
            match fs::metadata(p){Ok(m)=>sum+=m.len(),Err(e) if e.kind()==std::io::ErrorKind::NotFound=>{},Err(e)=>return Err(e.into())}
        }
        Ok(sum)
    }
    pub fn purge_expired(&mut self,at:i64)->Result<i64>{
        let cutoff=at-self.max_backlog;
        let tx=self.db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let count:i64=tx.query_row("SELECT COALESCE(sum(operation_count),0) FROM pending_operation WHERE captured_at_ms < ?",[cutoff],|r|r.get(0))?;
        if count>0 {tx.execute("DELETE FROM pending_operation WHERE captured_at_ms < ?",[cutoff])?;record_drop(&tx,"backlog_expired",count,at)?;}
        tx.commit()?;Ok(count)
    }
    fn remove_vehicle_only(&mut self,required:u64,at:i64)->Result<i64>{
        let mut dropped=0;
        while self.size_bytes()?+required>self.max_bytes{
            let row:Option<(i64,i64)>=self.db.query_row("SELECT sequence,vehicle_count FROM pending_operation WHERE vehicle_count=operation_count-1 AND vehicle_count>0 ORDER BY sequence LIMIT 1",[],|r|Ok((r.get(0)?,r.get(1)?))).optional()?;
            let Some((seq,count))=row else{break};
            // Keep the durable drop counter atomic with deletion, even if the
            // process dies before the next checkpoint or enqueue.
            let tx=self.db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            let removed=tx.execute("DELETE FROM pending_operation WHERE sequence=?",[seq])?;
            if removed==1{record_drop(&tx,"capacity_vehicle_shed",count,at)?;dropped+=count;}
            tx.commit()?;self.checkpoint()?;
        }
        if dropped>0{self.db.execute_batch("VACUUM")?;self.checkpoint()?;}
        Ok(dropped)
    }
    pub fn enqueue(&mut self,mut envelope:Value)->Result<Enqueue>{
        let at=now();self.purge_expired(at)?;
        let key=envelope["poll"]["idempotencyKey"].as_str().ok_or("missing poll key")?.to_owned();
        let captured=chrono::DateTime::parse_from_rfc3339(envelope["poll"]["capturedAt"].as_str().ok_or("missing capture")?)?.timestamp_millis();
        if self.db.query_row("SELECT 1 FROM pending_operation WHERE idempotency_key=?",[&key],|r|r.get::<_,i64>(0)).optional()?.is_some(){
            return Ok(Enqueue{stored:true,duplicate:true,dropped_vehicle_positions:0,dropped_other:0});
        }
        let mut dropped=0;
        let mut payload=crate::payload_codec::spool_envelope_json(&envelope);
        if self.size_bytes()?+payload.len() as u64+4096>self.max_bytes && envelope.get("batch").is_some(){
            if let Some(ops)=envelope["batch"]["operations"].as_array_mut(){
                let old=ops.len();ops.retain(|op|op["kind"]!="vehicle_state");dropped=(old-ops.len()) as i64;
            }
            envelope["batch"]["filteredEntities"]=json!([]);
            payload=crate::payload_codec::spool_envelope_json(&envelope);
        }
        let incoming_dropped=dropped;
        dropped+=self.remove_vehicle_only(payload.len() as u64+4096,at)?;
        let count=operations(&envelope).len() as i64+1;
        if self.size_bytes()?+payload.len() as u64+4096>self.max_bytes{
            let tx=self.db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            record_drop(&tx,"capacity_hard_limit",count,at)?;
            record_drop(&tx,"capacity_vehicle_shed",incoming_dropped,at)?;tx.commit()?;
            return Ok(Enqueue{stored:false,duplicate:false,dropped_vehicle_positions:dropped,dropped_other:count});
        }
        let vehicle=operations(&envelope).iter().filter(|x|x["kind"]=="vehicle_state").count() as i64;
        let priority=if operations(&envelope).iter().any(|x|x["kind"]=="stop_evidence"||x["kind"]=="service_alert"){0}else if vehicle>0{2}else{1};
        let tx=self.db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        tx.execute("INSERT INTO pending_operation(idempotency_key,captured_at_ms,enqueued_at_ms,priority,operation_count,vehicle_count,logical_bytes,payload) VALUES(?,?,?,?,?,?,?,?)",params![key,captured,at,priority,count,vehicle,payload.len() as i64,payload])?;
        record_drop(&tx,"capacity_vehicle_shed",incoming_dropped,at)?;tx.commit()?;
        self.checkpoint()?;
        if self.size_bytes()?>self.max_bytes{
            let tx=self.db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            tx.execute("DELETE FROM pending_operation WHERE idempotency_key=?",[&key])?;
            record_drop(&tx,"capacity_hard_limit",count,at)?;tx.commit()?;self.checkpoint()?;
            return Ok(Enqueue{stored:false,duplicate:false,dropped_vehicle_positions:dropped,dropped_other:count});
        }
        Ok(Enqueue{stored:true,duplicate:false,dropped_vehicle_positions:dropped,dropped_other:0})
    }
    pub fn peek(&self)->Result<Option<(i64,Value)>>{
        let row:Option<(i64,String)>=self.db.query_row("SELECT sequence,payload FROM pending_operation ORDER BY sequence LIMIT 1",[],|r|Ok((r.get(0)?,r.get(1)?))).optional()?;
        row.map(|(seq,p)|Ok((seq,serde_json::from_str(&p)?))).transpose()
    }
    pub fn acknowledge(&self,seq:i64)->Result<()> {self.db.execute("DELETE FROM pending_operation WHERE sequence=?",[seq])?;self.checkpoint()}
    pub fn stats(&self)->Result<Stats>{
        let (pending_count,pending_operations)=self.db.query_row("SELECT count(*),COALESCE(sum(operation_count),0) FROM pending_operation",[],|r|Ok((r.get(0)?,r.get(1)?)))?;
        let mut stmt=self.db.prepare("SELECT reason,dropped_count FROM dropped_operation ORDER BY reason")?;
        let dropped_by_reason:BTreeMap<String,i64>=stmt.query_map([],|r|Ok((r.get(0)?,r.get(1)?)))?.collect::<rusqlite::Result<_>>()?;
        Ok(Stats{pending_count,pending_operations,size_bytes:self.size_bytes()?,dropped_count:dropped_by_reason.values().sum(),dropped_by_reason})
    }
}
// CLI test driver, not a production worker. No network connections.
pub fn run(f:&Value,path:&Path)->Result<Value>{
    let max=f["maxBytes"].as_u64().ok_or("maxBytes")?;
    let backlog=f["maxBacklogMs"].as_i64().ok_or("maxBacklogMs")?;
    let mut spool=Spool::open(path,max,backlog)?;
    let mut results=Vec::new();
    for cmd in f["commands"].as_array().ok_or("commands")?{
        match cmd["op"].as_str().ok_or("op")?{
            "enqueue"=>results.push(serde_json::to_value(spool.enqueue(cmd["envelope"].clone())?)?),
            "peek"=>results.push(spool.peek()?.map(|(sequence,envelope)|json!({"sequence":sequence,"envelope":envelope})).unwrap_or(Value::Null)),
            "ack"=>{spool.acknowledge(cmd["sequence"].as_i64().ok_or("sequence")?)?;results.push(Value::Null);},
            "purge"=>results.push(json!(spool.purge_expired(cmd["now"].as_i64().ok_or("now")?)?)),
            "reopen"=>{drop(spool);spool=Spool::open(path,max,backlog)?;results.push(Value::Null);},
            "stats"=>{let mut stats=serde_json::to_value(spool.stats()?)?;stats.as_object_mut().unwrap().remove("sizeBytes");results.push(stats);},
            _=>return Err("unknown spool command".into()),
        }
    }
    Ok(json!(results))
}
