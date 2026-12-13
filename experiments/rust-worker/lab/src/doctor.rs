//! Read-only native startup diagnostics. Audit-only connection guard retained.
//! Does not create/open the spool, mutate database, or issue external requests.
use crate::db_connection::{RuntimeDb,env_integer};
use chrono::Utc;
use postgres::Client;
use serde_json::{Value,json};
use sha2::{Sha256,Digest};
use std::{collections::{BTreeMap,BTreeSet},path::Path,fs};
type Result<T>=std::result::Result<T,Box<dyn std::error::Error>>;
const GROUPS:[&str;6]=["atodotren_migration_admin","atodotren_ingest_writer","atodotren_web_reader","atodotren_backup_reader","atodotren_monitor_reader","atodotren_reporting_reader"];
const SCHEMAS:[&str;5]=["gtfs_static","ingest","core","analytics","operations"];
fn migration_inventory(dir:&Path)->Result<BTreeMap<String,String>>{
 let mut files=BTreeMap::new();let mut sequences=BTreeSet::new();
 for entry in fs::read_dir(dir)?{
  let e=entry?;let name=e.file_name().into_string().map_err(|_|"invalid migration filename")?;
  if !name.ends_with(".sql"){continue}
  let stem=&name[..name.len()-4];
  let Some((seq,suffix))=stem.split_once('_')else{return Err("invalid migration filename".into())};
  if !e.file_type()?.is_file()||seq.len()!=4||!seq.bytes().all(|c|c.is_ascii_digit())||!suffix.split('_').all(|s|!s.is_empty()&&s.bytes().all(|c|c.is_ascii_lowercase()||c.is_ascii_digit()))||!sequences.insert(seq.to_owned()){return Err("invalid or duplicate migration filename".into())}
  let data=fs::read_to_string(e.path())?;
  files.insert(name,format!("{:x}",Sha256::digest(data.as_bytes())));
 }
 if files.is_empty(){return Err("empty migration inventory".into())}
 Ok(files)
}
fn pass(checks:&mut Vec<Value>,name:&str,details:Value){checks.push(json!({"name":name,"status":"pass","details":details}));}
fn deferred(checks:&mut Vec<Value>,name:&str,details:Value){checks.push(json!({"name":name,"status":"deferred","details":details}));}
fn roles(pg:&mut Client,login:&str)->Result<()>{
 let groups:Vec<&str>=GROUPS.to_vec();
 let rows=pg.query("SELECT rolname::text,rolcanlogin,rolinherit,rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls FROM pg_roles WHERE rolname::text=ANY($1) OR rolname::text=$2",&[&groups,&login])?;
 if rows.len()!=GROUPS.len()+1{return Err("database.roles: missing required roles".into())}
 for row in rows{
  let role:String=row.get(0);let can_login:bool=row.get(1);let inherit:bool=row.get(2);let unsafe_role:bool=row.get(3);
  if unsafe_role||can_login!=(role==login)||(role==login&&!inherit){return Err("database.roles: unsafe role attributes".into())}
 }
 let direct=pg.query("SELECT granted.rolname::text,m.admin_option,m.inherit_option,m.set_option FROM pg_auth_members m JOIN pg_roles member ON member.oid=m.member JOIN pg_roles granted ON granted.oid=m.roleid WHERE member.rolname::text=$1",&[&login])?;
 if direct.len()!=1||direct[0].get::<_,String>(0)!="atodotren_ingest_writer"||direct[0].get::<_,bool>(1)||!direct[0].get::<_,bool>(2)||direct[0].get::<_,bool>(3){return Err("database.roles: invalid direct membership".into())}
 let parents:i64=pg.query_one("SELECT count(*) FROM pg_auth_members m JOIN pg_roles member ON member.oid=m.member WHERE member.rolname::text=ANY($1)",&[&groups])?.get(0);
 if parents!=0{return Err("database.roles: group has parent memberships".into())}
 Ok(())
}
pub fn inspect(pg:&mut Client,dir:&Path,max_skew:u64)->Result<Value>{
 let mut checks=vec![];
 let connection=pg.query_one("SELECT current_user::text,current_database()::text,current_setting('server_version_num')::integer,pg_is_in_recovery(),trunc(extract(epoch FROM clock_timestamp())*1000)::bigint",&[])?;
 let skew=Utc::now().timestamp_millis().abs_diff(connection.get::<_,i64>(4));
 let login:String=connection.get(0);let db:String=connection.get(1);let major=connection.get::<_,i32>(2)/10000;
 if connection.get::<_,bool>(3){return Err("database.connection: read-only recovery server".into())}
 pass(&mut checks,"database.connection",json!({"database":db,"user":login,"inRecovery":false}));
 if !(16..=18).contains(&major){return Err("database.version: unsupported PostgreSQL major".into())}
 roles(pg,&login)?;pass(&mut checks,"database.roles",json!({"groupRoles":GROUPS,"runtimeMembership":{"admin":false,"inherit":true,"set":false}}));
 pass(&mut checks,"database.version",json!({"major":major,"minimum":16,"maximum":18}));
 let expected=migration_inventory(dir)?;
 let applied=pg.query("SELECT name,checksum FROM operations.schema_migration ORDER BY name",&[])?.into_iter().map(|r|(r.get::<_,String>(0),r.get::<_,String>(1))).collect::<BTreeMap<_,_>>();
 if applied!=expected{return Err("database.migrations: missing, unexpected or modified migrations".into())}
 pass(&mut checks,"database.migrations",json!({"count":expected.len(),"latest":expected.keys().last()}));
 let schemas=SCHEMAS.to_vec();
 let permission=pg.query_one("SELECT COALESCE(bool_and(has_schema_privilege(current_user,s,'USAGE') AND NOT has_schema_privilege(current_user,s,'CREATE')),false) FROM unnest($1::text[]) s",&[&schemas])?.get::<_,bool>(0);
 let p=pg.query_one("SELECT pg_has_role(current_user,'atodotren_ingest_writer','MEMBER') AND NOT has_schema_privilege(current_user,'api','USAGE') AND NOT has_schema_privilege(current_user,'public','USAGE') AND NOT has_schema_privilege(current_user,'public','CREATE')",&[])?.get::<_,bool>(0);
 if !permission||!p{return Err("database.permissions: unsafe schema access".into())}
 pg.query("SELECT checked_at FROM operations.database_health",&[])?;
 pass(&mut checks,"database.permissions",json!({"role":"atodotren_ingest_writer","schemaUsage":SCHEMAS,"apiUsage":false,"schemaCreate":false,"publicUsage":false,"publicCreate":false}));
 if skew>max_skew{return Err("clock.skew: database clock outside limit".into())}
 pass(&mut checks,"clock.skew",json!({"skewMs":skew,"maximumMs":max_skew}));
 let f=pg.query_opt("SELECT active.id::text,active.sha256,(SELECT count(*) FROM gtfs_static.route WHERE feed_version_id=active.id),(SELECT count(*) FROM gtfs_static.route_line_map WHERE feed_version_id=active.id),(SELECT count(*) FROM gtfs_static.trip WHERE feed_version_id=active.id),(SELECT count(*) FROM gtfs_static.trip_pattern_map WHERE feed_version_id=active.id),(SELECT count(*) FROM gtfs_static.stop WHERE feed_version_id=active.id),(SELECT count(*) FROM gtfs_static.stop_station_map WHERE feed_version_id=active.id) FROM gtfs_static.current_feed_version active WHERE active.network_slug='madrid'",&[])?.ok_or("feeds.static: no active Madrid feed")?;
 let counts=[f.get::<_,i64>(2),f.get::<_,i64>(4),f.get::<_,i64>(6)];
 if counts.iter().any(|n|*n<=0)||counts!=[f.get::<_,i64>(3),f.get::<_,i64>(5),f.get::<_,i64>(7)]{return Err("feeds.static: incomplete stable mapping coverage".into())}
 pass(&mut checks,"feeds.static",json!({"network":"madrid","versionId":f.get::<_,String>(0),"checksum":f.get::<_,String>(1),"counts":{"routes":counts[0],"trips":counts[1],"stops":counts[2]}}));
 let latest=pg.query_opt("SELECT captured_at::text,feed_kind::text,GREATEST(0,trunc(extract(epoch FROM clock_timestamp()-captured_at)*1000))::bigint FROM ingest.poll_run WHERE result_class='success' ORDER BY captured_at DESC LIMIT 1",&[])?;
 let freshness=env_integer("INGEST_STALE_AFTER_MS",120000,1,86400000)?;
 let (age,fresh,detail)=match latest{Some(r)=>{let age=r.get::<_,i64>(2) as u64;(Some(age),age<=freshness,json!({"latestSuccessfulPollAt":r.get::<_,String>(0),"latestFeedKind":r.get::<_,String>(1)}))},None=>(None,false,json!({}))};
 let mut detail=detail;detail["ageMs"]=json!(age);detail["fresh"]=json!(fresh);detail["freshnessLimitMs"]=json!(freshness);
 if fresh{pass(&mut checks,"feeds.realtime",detail)}else{deferred(&mut checks,"feeds.realtime",detail)}
 deferred(&mut checks,"spool.storage",json!({"reason":"read-only diagnostic does not open or modify the spool"}));
 deferred(&mut checks,"heartbeat.configuration",json!({"configured":std::env::var("HEARTBEAT_URL").is_ok_and(|s|!s.trim().is_empty())}));
 Ok(json!({"ok":true,"scope":"native-audit","checks":checks}))
}
pub fn serve()->Result<Value>{
 if std::env::var("ATODOTREN_NATIVE_EXPERIMENT").as_deref()!=Ok("true"){return Err("ATODOTREN_NATIVE_EXPERIMENT=true required".into())}
 let db=RuntimeDb::from_env("atodotren-native-doctor")?;db.require_audit_target()?;
 let mut pg=db.connect()?;
 let dir=std::env::var("MIGRATIONS_DIR").unwrap_or_else(|_|"migrations".into());
 inspect(&mut pg,Path::new(&dir),env_integer("DOCTOR_MAX_CLOCK_SKEW_MS",5000,1,120000)?)
}
