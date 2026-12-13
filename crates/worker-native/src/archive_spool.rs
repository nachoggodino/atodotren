//! PR #40 archive spool protocol. Isolated from the normalized outage spool.
//! This writer is audit-only until the asynchronous producer is integrated.
//! The TS static producer and uploader retain their existing responsibilities.
use chrono::{DateTime, SecondsFormat, Utc};
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde_json::{Value,json};
use sha2::{Digest,Sha256};
use std::{
    fs::{self, File, OpenOptions, DirBuilder},
    io::{self, Read, Write},
    os::unix::{ffi::OsStrExt, fs::{DirBuilderExt, OpenOptionsExt}},
    path::{Path, PathBuf},
    time::{Duration, SystemTime},
};
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
const MAX_MEMBER: u64 = 64 * 1024 * 1024;
const MAX_STATIC: u64 = 256 * 1024 * 1024;
const MAX_METADATA: u64 = 4096;
const OVERHEAD: u64 = 16 * 1024;
const SCHEMA: &str = "
PRAGMA synchronous=FULL;
PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS reservations(id TEXT PRIMARY KEY, bytes INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS allocating(id TEXT PRIMARY KEY REFERENCES reservations(id) ON DELETE CASCADE);
CREATE TABLE IF NOT EXISTS reconcile_state(id INTEGER PRIMARY KEY, checked_at INTEGER NOT NULL, bytes INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS static_seen(source TEXT PRIMARY KEY, sha256 TEXT NOT NULL);";

#[derive(Clone)]
pub struct Options { pub path: PathBuf, pub max_bytes: u64, pub min_free_bytes: u64 }
pub struct Event<'a> {
    pub kind: &'a str,
    pub url: &'a str,
    pub observed_at: DateTime<Utc>,
    pub attempt: u32,
    pub status: Option<u16>,
    pub error: Option<&'a str>,
    pub body: Option<&'a [u8]>,
}

fn mkdir(path: &Path) -> io::Result<()> {
    DirBuilder::new().recursive(true).mode(0o700).create(path)
}
fn sync_dir(path: &Path) -> io::Result<()> { File::open(path)?.sync_all() }
fn durable_file(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let mut f = OpenOptions::new().write(true).create_new(true).mode(0o600).open(path)?;
    f.write_all(bytes)?;
    f.sync_all()
}
fn random_uuid() -> io::Result<String> {
    let mut b = [0u8;16];
    File::open("/dev/urandom")?.read_exact(&mut b)?;
    b[6]=(b[6]&15)|64;
    b[8]=(b[8]&63)|128;
    let mut id=String::with_capacity(36);
    for (i,v) in b.iter().enumerate() {
        if [4,6,8,10].contains(&i) { id.push('-'); }
        use std::fmt::Write as _;
        write!(&mut id,"{v:02x}").expect("write to string");
    }
    Ok(id)
}
fn valid_id(id: &str) -> bool {
    let b=id.as_bytes();
    if b.len()!=61 { return false; }
    for (i,c) in b.iter().enumerate() {
        let valid=match i {
            4|7|13|16|24|33|38|43|48 => *c==b'-',
            10 => *c==b'T',
            19 => *c==b'.',
            23 => *c==b'Z',
            0..=23 => c.is_ascii_digit(),
            _ => c.is_ascii_digit() || (b'a'..=b'f').contains(c),
        };
        if !valid { return false; }
    }
    true
}
fn free_bytes(path: &Path) -> io::Result<u64> {
    let path=std::ffi::CString::new(path.as_os_str().as_bytes())?;
    let mut stats=std::mem::MaybeUninit::<libc::statvfs>::uninit();
    // SAFETY: path is a NUL-terminated CString, output is valid storage;
    // libc initializes the statvfs struct on a successful return.
    if unsafe { libc::statvfs(path.as_ptr(),stats.as_mut_ptr()) } != 0 {
        return Err(io::Error::last_os_error());
    }
    let stats=unsafe { stats.assume_init() };
    Ok((stats.f_frsize as u64).saturating_mul(stats.f_bavail as u64))
}
// Page through reservations with a stable keyset, never an unbounded Vec.
// Mutations occur after the read statement is dropped; writers share BEGIN IMMEDIATE.
fn pages(tx:&Transaction<'_>,table:&str,mut visit:impl FnMut(&str)->Result<()>)->Result<()>{
    let query=match table{
        "allocating"=>"SELECT id FROM allocating WHERE id>? ORDER BY id LIMIT 256",
        "reservations"=>"SELECT id FROM reservations WHERE id>? ORDER BY id LIMIT 256",
        _=>return Err("invalid quota table".into()),
    };
    let mut last=String::new();
    loop{
        let rows={
            let mut s=tx.prepare(query)?;
            let rows=s.query_map([&last],|r|r.get::<_,String>(0))?.collect::<rusqlite::Result<Vec<String>>>()?;
            rows
        };
        if rows.is_empty(){break}
        for id in &rows{
            if !valid_id(id){return Err("invalid archive reservation".into())}
            visit(id)?;
        }
        last=rows.last().unwrap().clone();
        if rows.len()<256{break}
    }
    // Empty IDs are not valid but are excluded by the initial keyset boundary.
    let bad:i64=tx.query_row(match table{
        "allocating"=>"SELECT count(*) FROM allocating WHERE id<= ''",
        _=>"SELECT count(*) FROM reservations WHERE id<= ''",
    },[],|r|r.get(0))?;
    if bad!=0{return Err("invalid archive reservation".into())}
    Ok(())
}
fn reconcile(tx: &Transaction<'_>, staging:&Path, ready:&Path, now:i64)->Result<()> {
    let checked:Option<i64>=tx.query_row("SELECT checked_at FROM reconcile_state WHERE id=1",[],|r|r.get(0)).optional()?;
    if checked.is_some_and(|at|now>=at&&now-at<60_000){return Ok(())}
    pages(tx,"allocating",|id|{
        if ready.join(id).try_exists()? {tx.execute("DELETE FROM allocating WHERE id=?",[id])?;}
        Ok(())
    })?;
    pages(tx,"reservations",|id|{
        if !staging.join(id).try_exists()?&&!ready.join(id).try_exists()?{
            tx.execute("DELETE FROM reservations WHERE id=?",[id])?;
        }
        Ok(())
    })?;
    tx.execute("INSERT OR REPLACE INTO reconcile_state SELECT 1,?,coalesce(sum(bytes),0) FROM reservations",[now])?;
    Ok(())
}
pub struct ArchiveSpool { options:Options, staging:PathBuf, ready:PathBuf, db:Connection }
impl ArchiveSpool {
    pub fn open(options:Options)->Result<Self>{
        if !options.path.is_absolute()||options.max_bytes<OVERHEAD||options.max_bytes>9_007_199_254_740_991||options.min_free_bytes>9_007_199_254_740_991{
            return Err("invalid archive spool options".into())
        }
        let staging=options.path.join("staging");
        let ready=options.path.join("ready");
        mkdir(&options.path)?;mkdir(&staging)?;mkdir(&ready)?;sync_dir(&options.path)?;
        let db=Connection::open(options.path.join("quota.sqlite3"))?;
        db.busy_timeout(Duration::from_millis(500))?;
        db.execute_batch(SCHEMA)?;
        Ok(Self{options,staging,ready,db})
    }
    fn reserve(&mut self,id:&str,bytes:u64)->Result<()>{
        let record=self.staging.join(id);
        let mut made=false;
        let result=(||->Result<()>{
            let tx=self.db.transaction_with_behavior(TransactionBehavior::Immediate)?;
            reconcile(&tx,&self.staging,&self.ready,Utc::now().timestamp_millis())?;
            let used:i64=tx.query_row("SELECT bytes FROM reconcile_state WHERE id=1",[],|r|r.get(0))?;
            if used<0||(used as u64).saturating_add(bytes)>self.options.max_bytes{return Err("archive spool byte limit reached".into())}
            let allocated:i64=tx.query_row("SELECT coalesce(sum(bytes),0) FROM allocating JOIN reservations USING(id)",[],|r|r.get(0))?;
            if allocated<0||free_bytes(&self.options.path)?<self.options.min_free_bytes.saturating_add(bytes).saturating_add(allocated as u64){
                return Err("archive spool disk reserve reached".into())
            }
            tx.execute("INSERT INTO reservations(id,bytes) VALUES(?,?)",params![id,bytes as i64])?;
            tx.execute("INSERT INTO allocating(id) VALUES(?)",[id])?;
            DirBuilder::new().mode(0o700).create(&record)?;
            made=true;sync_dir(&self.staging)?;
            tx.execute("UPDATE reconcile_state SET bytes=bytes+? WHERE id=1",[bytes as i64])?;
            tx.commit()?;Ok(())
        })();
        if result.is_err()&&made{
            // The producer has not yet written any capture bytes.
            fs::remove_dir(&record)?;sync_dir(&self.staging)?;
        }
        result
    }
    fn release(&mut self,id:&str)->Result<()>{
        let tx=self.db.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let bytes:Option<i64>=tx.query_row("DELETE FROM reservations WHERE id=? RETURNING bytes",[id],|r|r.get(0)).optional()?;
        if let Some(bytes)=bytes{tx.execute("UPDATE reconcile_state SET bytes=bytes-? WHERE id=1",[bytes])?;}
        tx.commit()?;Ok(())
    }
    fn publish(&self,id:&str)->Result<()>{
        let stage=self.staging.join(id);
        sync_dir(&stage)?;
        fs::rename(&stage,self.ready.join(id))?;
        sync_dir(&self.ready)?;sync_dir(&self.staging)?;
        self.db.execute("DELETE FROM allocating WHERE id=?",[id])?;
        Ok(())
    }
    pub fn capture(&mut self,e:Event<'_>)->Result<String>{
        let source=match e.kind{"trip_updates"=>"trip-updates","vehicle_positions"=>"vehicle-positions","service_alerts"=>"service-alerts",_=>return Err("invalid archive feed kind".into())};
        let url=reqwest::Url::parse(e.url)?;
        if !matches!(url.scheme(),"http"|"https")||url.host_str().is_none(){return Err("invalid archive source URL".into())}
        let safe_url=format!("{}{}",url.origin().ascii_serialization(),url.path()).chars().take(2048).collect::<String>();
        let observed_at=e.observed_at.to_rfc3339_opts(SecondsFormat::Millis,true);
        let id=format!("{}-{}",observed_at.replace(':',"-"),random_uuid()?);
        if !valid_id(&id){return Err("invalid archive capture timestamp".into())}
        let bytes=e.body.map_or(0,|b|b.len() as u64);
        if bytes>MAX_MEMBER{return Err("archive payload exceeds supported size".into())}
        if e.attempt==0||e.attempt>2||e.error.is_none()!=e.body.is_some(){return Err("invalid archive attempt".into())}
        let outcome=match e.error{
            None=>"success",
            Some("response_too_large")=>"too-large",
            Some(_) if e.status.is_some_and(|s|!(200..300).contains(&s))=>"http-error",
            Some(_)=>"transport-error",
        };
        let sha=e.body.map(|b|format!("{:x}",Sha256::digest(b)));
        let mut meta=json!({"schemaVersion":1,"source":source,"observedAt":observed_at,"url":safe_url,
            "outcome":outcome,"httpStatus":e.status,"payloadBytes":bytes,"sha256":sha,"attempt":e.attempt});
        if let Some(error)=e.error{meta["error"]=json!(error);}
        let mut data=serde_json::to_vec(&meta)?;data.push(b'\n');
        if data.len() as u64>MAX_METADATA{return Err("archive metadata exceeds supported size".into())}
        let charge=bytes.div_ceil(4096)*4096+OVERHEAD;
        self.reserve(&id,charge)?;
        let stage=self.staging.join(&id);
        let written=(||->Result<()>{
            if let Some(body)=e.body{durable_file(&stage.join("payload.bin"),body)?;}
            durable_file(&stage.join("metadata.json"),&data)?;
            Ok(())
        })();
        if let Err(e)=written{
            // Only our unpublished, known-failed write is disposable.
            fs::remove_dir_all(&stage)?;sync_dir(&self.staging)?;self.release(&id)?;
            return Err(e);
        }
        // Once metadata is durable leave the staging record for recovery if
        // publication fails, rather than deleting the original.
        self.publish(&id)?;
        Ok(id)
    }
    fn atomic_json(&self,name:&str,value:&Value)->Result<()>{
        let temp=self.options.path.join(format!(".archive-{}.tmp",random_uuid()?));
        let mut bytes=serde_json::to_vec(value)?;bytes.push(b'\n');
        let result=(||->Result<()>{
            durable_file(&temp,&bytes)?;
            fs::rename(&temp,self.options.path.join(name))?;
            sync_dir(&self.options.path)?;Ok(())
        })();
        if temp.try_exists()?{fs::remove_file(temp)?;}
        result
    }
    pub fn rejection(&self,at:i64)->Result<()>{self.atomic_json("capture-last-rejected.json",&json!({"atMs":at,"code":"capture-rejected"}))}
    pub fn read_producer_status(&self)->Result<Value>{
        let mut data=Vec::new();
        File::open(self.options.path.join("producer.json"))?.take(MAX_METADATA+1).read_to_end(&mut data)?;
        if data.len() as u64>MAX_METADATA{return Err("archive producer status exceeds bound".into())}
        Ok(serde_json::from_slice(&data)?)
    }
    pub fn producer_status(&self,started:i64,intervals:&Value,committed:&Value)->Result<()>{
        self.atomic_json("producer.json",&json!({"schemaVersion":1,"startedAtMs":started,"intervals":intervals,"committed":committed}))
    }
    pub fn recover(&mut self,now:SystemTime)->Result<u64>{
        let mut incomplete=0;
        for entry in fs::read_dir(&self.staging)?{
            let entry=entry?;
            let id=match entry.file_name().into_string(){Ok(s) if valid_id(&s)=>s,_=>continue};
            if !entry.file_type()?.is_dir(){continue}
            let path=entry.path();
            let modified=match entry.metadata(){Ok(m)=>m.modified()?,Err(e) if e.kind()==io::ErrorKind::NotFound=>continue,Err(e)=>return Err(e.into())};
            if now.duration_since(modified).unwrap_or_default()<Duration::from_secs(120){continue}
            let good=match valid_stage(&path){
                Ok(valid)=>valid,
                Err(e) if e.kind()==io::ErrorKind::NotFound=>false,
                Err(e)=>return Err(e.into()),
            };
            if !path.try_exists()?{continue}
            if good {
                self.publish(&id)?;
            }else{
                incomplete+=1;
                match fs::remove_dir(&path){
                    Ok(())=>{},
                    Err(e) if e.kind()==io::ErrorKind::DirectoryNotEmpty=>{
                        let quarantine=self.options.path.join("quarantine");
                        mkdir(&quarantine)?;sync_dir(&self.options.path)?;
                        let destination=quarantine.join(&id);
                        if destination.try_exists()?{return Err("archive quarantine destination exists".into())}
                        fs::rename(&path,&destination)?;sync_dir(&quarantine)?;
                    },
                    Err(e) if e.kind()==io::ErrorKind::NotFound=>continue,
                    Err(e)=>return Err(e.into()),
                }
                sync_dir(&self.staging)?;self.release(&id)?;
            }
        }
        Ok(incomplete)
    }
}
fn valid_stage(path:&Path)->io::Result<bool>{
    let mut data=Vec::new();
    File::open(path.join("metadata.json"))?.take(MAX_METADATA+1).read_to_end(&mut data)?;
    if data.len() as u64>MAX_METADATA{return Ok(false)}
    let Ok(meta)=serde_json::from_slice::<Value>(&data)else{return Ok(false)};
    let Some(bytes)=meta["payloadBytes"].as_u64()else{return Ok(false)};
    let limit=if meta["source"]=="gtfs-static"&&meta["outcome"]=="success"{MAX_STATIC}else{MAX_MEMBER};
    if meta["schemaVersion"]!=1||bytes>limit{return Ok(false)}
    if meta.get("sha256")==Some(&Value::Null){return Ok(bytes==0)}
    let Some(expected)=meta["sha256"].as_str()else{return Ok(false)};
    let mut input=File::open(path.join("payload.bin"))?;
    let mut hash=Sha256::new();let mut count=0u64;let mut buf=[0u8;8192];
    loop{
        let n=input.read(&mut buf)?;
        if n==0{break}
        count+=n as u64;if count>bytes{return Ok(false)}
        hash.update(&buf[..n]);
    }
    Ok(count==bytes&&format!("{:x}",hash.finalize())==expected)
}

#[cfg(test)]
mod tests{
    use super::*;
    struct Temp(PathBuf);
    impl Temp{fn new()->Self{let p=std::env::temp_dir().join(format!("native-archive-{}",random_uuid().unwrap()));mkdir(&p).unwrap();Self(p)}}
    impl Drop for Temp{fn drop(&mut self){let _=fs::remove_dir_all(&self.0);}}
    fn event<'a>(body:Option<&'a [u8]>,error:Option<&'a str>,status:Option<u16>)->Event<'a>{
        Event{kind:"trip_updates",url:"https://gtfsrt.renfe.com/trip_updates.pb?secret=redacted",observed_at:Utc::now(),attempt:1,status,error,body}
    }
    #[test]fn capture_and_shared_quota(){
        let t=Temp::new();let o=Options{path:t.0.clone(),max_bytes:20*1024,min_free_bytes:0};
        let mut a=ArchiveSpool::open(o.clone()).unwrap();let mut b=ArchiveSpool::open(o).unwrap();
        let id=a.capture(event(Some(&[8,127,255]),None,Some(200))).unwrap();
        assert!(valid_id(&id));
        let ready=t.0.join("ready").join(&id);
        assert_eq!(fs::read(ready.join("payload.bin")).unwrap(),[8,127,255]);
        let m:Value=serde_json::from_slice(&fs::read(ready.join("metadata.json")).unwrap()).unwrap();
        assert_eq!(m["url"],"https://gtfsrt.renfe.com/trip_updates.pb");
        assert_eq!(m["sha256"],format!("{:x}",Sha256::digest([8,127,255])));
        assert!(b.capture(event(None,Some("http_5xx"),Some(503))).is_err());
        assert_eq!(fs::read_dir(t.0.join("ready")).unwrap().count(),1);
        fs::rename(&ready,t.0.join("staging").join(&id)).unwrap();
        assert_eq!(b.recover(SystemTime::now()).unwrap(),0);
        assert_eq!(b.recover(SystemTime::now()+Duration::from_secs(180)).unwrap(),0);
        assert!(ready.is_dir());
        fs::rename(&ready,t.0.join("staging").join(&id)).unwrap();
        fs::remove_file(t.0.join("staging").join(&id).join("metadata.json")).unwrap();
        assert_eq!(b.recover(SystemTime::now()+Duration::from_secs(180)).unwrap(),1);
        assert_eq!(fs::read(t.0.join("quarantine").join(id).join("payload.bin")).unwrap(),[8,127,255]);
        assert!(b.capture(event(None,Some("http_5xx"),Some(503))).is_ok());
    }
    #[test]fn free_space_and_incident_contract(){
        let t=Temp::new();
        let mut a=ArchiveSpool::open(Options{path:t.0.clone(),max_bytes:64*1024,min_free_bytes:9_007_199_254_740_991}).unwrap();
        assert!(a.capture(event(Some(&[]),None,Some(200))).is_err());
        a.rejection(123).unwrap();a.producer_status(100,&json!({"trip_updates":30000}),&json!({"trip_updates":123})).unwrap();
        let read=|name|serde_json::from_slice::<Value>(&fs::read(t.0.join(name)).unwrap()).unwrap();
        assert_eq!(read("capture-last-rejected.json"),json!({"atMs":123,"code":"capture-rejected"}));
        assert_eq!(read("producer.json")["committed"]["trip_updates"],123);
    }
}
