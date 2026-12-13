use postgres::{Client,NoTls};
use rusqlite::{Connection,params};
use serde_json::{Value,json};
use std::{fs,path::Path};

const SCHEMA:&str="PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
CREATE TABLE IF NOT EXISTS pending_operation(sequence INTEGER PRIMARY KEY AUTOINCREMENT,idempotency_key TEXT NOT NULL UNIQUE,captured_at_ms INTEGER NOT NULL,enqueued_at_ms INTEGER NOT NULL,priority INTEGER NOT NULL,operation_count INTEGER NOT NULL,vehicle_count INTEGER NOT NULL,logical_bytes INTEGER NOT NULL,payload TEXT NOT NULL) STRICT;
CREATE INDEX IF NOT EXISTS pending_operation_order_idx ON pending_operation(sequence);
CREATE INDEX IF NOT EXISTS pending_operation_age_idx ON pending_operation(captured_at_ms);
CREATE TABLE IF NOT EXISTS dropped_operation(reason TEXT PRIMARY KEY,dropped_count INTEGER NOT NULL DEFAULT 0,updated_at_ms INTEGER NOT NULL) STRICT;";
fn open(path:&str)->rusqlite::Result<Connection>{let c=Connection::open(path)?;c.execute_batch(SCHEMA)?;Ok(c)}
pub fn run(f:&Value,path:&str)->Result<Value,Box<dyn std::error::Error>>{
    let dir=Path::new(path).parent().unwrap();fs::create_dir_all(dir)?;
    let url=std::env::var("RUST_LAB_DATABASE_URL")?;
    assert_eq!(url,"postgresql://rust_lab:rust_lab@127.0.0.1:5432/rust_lab");
    let envelopes=f["envelopes"].as_array().unwrap();
    let db=open(path)?;
    for envelope in envelopes{
        let payload=envelope.to_string();
        let key=envelope["poll"]["idempotencyKey"].as_str().unwrap();
        let captured=chrono::DateTime::parse_from_rfc3339(envelope["poll"]["capturedAt"].as_str().unwrap())?.timestamp_millis();
        let count=envelope["batch"]["operations"].as_array().unwrap().len() as i64+1;
        db.execute("INSERT OR IGNORE INTO pending_operation(idempotency_key,captured_at_ms,enqueued_at_ms,priority,operation_count,vehicle_count,logical_bytes,payload) VALUES(?,?,?,0,?,0,?,?)",params![key,captured,captured,count,payload.len() as i64,payload])?;
        db.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)")?;
        db.execute("INSERT OR IGNORE INTO pending_operation(idempotency_key,captured_at_ms,enqueued_at_ms,priority,operation_count,vehicle_count,logical_bytes,payload) VALUES(?,?,?,0,?,0,?,?)",params![key,captured,captured,count,payload.len() as i64,payload])?;
    }
    drop(db); // recover after restart
    let db=open(path)?;
    let queued:i64=db.query_row("SELECT count(*) FROM pending_operation",[],|r|r.get(0))?;
    let mut pg=Client::connect(&url,NoTls)?;
    pg.batch_execute("CREATE TEMP TABLE rust_lab_evidence(id text PRIMARY KEY,payload jsonb NOT NULL)")?;
    let insert=pg.prepare("INSERT INTO rust_lab_evidence VALUES($1,$2::text::jsonb) ON CONFLICT DO NOTHING")?;
    let mut replayed=0;
    loop{
        let item=db.query_row("SELECT sequence,idempotency_key,payload FROM pending_operation ORDER BY sequence LIMIT 1",[],|r|Ok((r.get::<_,i64>(0)?,r.get::<_,String>(1)?,r.get::<_,String>(2)?)));
        let (seq,key,payload)=match item{Ok(x)=>x,Err(rusqlite::Error::QueryReturnedNoRows)=>break,Err(e)=>return Err(e.into())};
        if replayed==0{
            // Rollback a transaction before ACK, then retry it.
            let mut tx=pg.transaction()?;tx.execute(&insert,&[&key,&payload])?;tx.rollback()?;
            let count:i64=pg.query_one("SELECT count(*) FROM rust_lab_evidence",&[])?.get(0);assert_eq!(count,0);
        }
        let mut tx=pg.transaction()?;tx.execute(&insert,&[&key,&payload])?;tx.commit()?;
        if replayed==0{ // simulate commit-before-ack failure
            let mut tx=pg.transaction()?;tx.execute(&insert,&[&key,&payload])?;tx.commit()?;
        }
        db.execute("DELETE FROM pending_operation WHERE sequence=?",[seq])?;
        db.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)")?;
        replayed+=1;
    }
    let mut rows=Vec::new();
    for r in pg.query("SELECT payload::text FROM rust_lab_evidence ORDER BY id",&[])?{
        rows.push(serde_json::from_str::<Value>(&r.get::<_,String>(0))?);
    }
    let pending:i64=db.query_row("SELECT count(*) FROM pending_operation",[],|r|r.get(0))?;
    Ok(json!({"queued":queued,"replayed":replayed,"pending":pending,"rows":rows}))
}
