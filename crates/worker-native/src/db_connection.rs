//! PostgreSQL TLS contract. Secure by default: unlike legacy JS "require",
//! native require verifies the server against public roots. No insecure bypass.
use postgres::{Client,Config,NoTls,config::{Host,SslMode}};
use rustls::{ClientConfig,RootCertStore,pki_types::{CertificateDer,pem::PemObject}};
use serde_json::{Value,json};
use std::{path::Path,sync::Arc,time::Duration};
use tokio_postgres_rustls::MakeRustlsConnect;
type Result<T>=std::result::Result<T,Box<dyn std::error::Error>>;
fn roots(mode:&str,ca:Option<&Path>)->Result<RootCertStore>{
 let mut roots=RootCertStore::empty();
 match mode{
  "require" if ca.is_none()=>roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned()),
  "verify-full"=>{
   let path=ca.ok_or("verify-full requires DATABASE_CA_CERT_PATH")?;
   for cert in CertificateDer::pem_file_iter(path)?{roots.add(cert?)?;}
   if roots.is_empty(){return Err("empty CA bundle".into())}
  },
  _=>return Err("invalid TLS mode or CA combination".into())
 }
 Ok(roots)
}
fn config(url:&str,mode:&str,timeout_ms:u64,application:&str)->Result<Config>{
 if timeout_ms==0||timeout_ms>120000{return Err("invalid connection timeout".into())}
 let mut url=reqwest::Url::parse(url).map_err(|_|"invalid PostgreSQL URL")?;
 if !["postgres","postgresql"].contains(&url.scheme())||url.host_str().is_none()||url.path()=="/"||url.path().is_empty(){return Err("invalid PostgreSQL URL".into())}
 // DATABASE_SSL_MODE is authoritative, as in the TypeScript config.
 let pairs:Vec<_>=url.query_pairs().filter(|(k,_)|k!="sslmode").map(|(k,v)|(k.into_owned(),v.into_owned())).collect();
 url.set_query(None);if !pairs.is_empty(){url.query_pairs_mut().extend_pairs(pairs);}
 let mut cfg:Config=url.as_str().parse().map_err(|_|"unsupported PostgreSQL connection options")?;
 cfg.ssl_mode(match mode{"disable"=>SslMode::Disable,"require"|"verify-full"=>SslMode::Require,_=>return Err("invalid DATABASE_SSL_MODE".into())});
 cfg.connect_timeout(Duration::from_millis(timeout_ms)).application_name(application);
 Ok(cfg)
}
fn open_session(cfg:&Config,mode:&str,ca:Option<&Path>)->Result<Client>{
 let client=if mode=="disable"{
  if ca.is_some(){return Err("CA requires verify-full".into())}
  cfg.connect(NoTls)?
 }else{
  let tls=ClientConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
   .with_safe_default_protocol_versions()?
   .with_root_certificates(roots(mode,ca)?)
   .with_no_client_auth();
  cfg.connect(MakeRustlsConnect::new(tls))?
 };
 Ok(client)
}
fn connect(cfg:&Config,mode:&str,ca:Option<&Path>,statement_ms:u64)->Result<Client>{
 if statement_ms==0||statement_ms>i32::MAX as u64{return Err("invalid statement timeout".into())}
 let mut client=open_session(cfg,mode,ca)?;
 client.query_one("SELECT set_config('statement_timeout',$1,false)",&[&statement_ms.to_string()])?;
 Ok(client)
}
pub fn run(f:&Value)->Result<Value>{
 let url=std::env::var("TEST_TLS_DATABASE_URL")?;
 let mut out=vec![];
 for spec in f["cases"].as_array().ok_or("cases")?{
  let mode=spec["mode"].as_str().ok_or("mode")?;
  let mut u=reqwest::Url::parse(&url)?;
  if let Some(host)=spec["host"].as_str(){u.set_host(Some(host)).map_err(|_|"host")?;}
  let cfg=config(u.as_str(),mode,5000,"atodotren-native-tls-audit")?;
  // This guard is independent of fixture input. Never connect outside CI.
  if cfg.get_dbname()!=Some("atodotren_audit")||cfg.get_user()!=Some("atodotren_worker")||
    cfg.get_hosts().len()!=1||!matches!(&cfg.get_hosts()[0],Host::Tcp(h) if h=="localhost"||h=="127.0.0.1")||
    cfg.get_hostaddrs().iter().any(|a|!a.is_loopback()){return Err("refusing non-disposable database".into())}
  let ca=spec["ca"].as_str().map(Path::new);
  match connect(&cfg,mode,ca,1500){
   Ok(mut pg)=>{
    let row=pg.query_one("SELECT ssl, current_setting('statement_timeout'),current_setting('application_name') FROM pg_stat_ssl WHERE pid=pg_backend_pid()",&[])?;
    out.push(json!({"ok":true,"ssl":row.get::<_,bool>(0),"statementTimeout":row.get::<_,String>(1),"applicationName":row.get::<_,String>(2)}));
   },
   // Do not surface the URL, password, or server error to the report.
   Err(_)=>out.push(json!({"ok":false}))
  }
 }
 Ok(json!(out))
}
#[cfg(test)]
mod tests{
 use super::*;
 #[test]fn no_plaintext_fallback(){
  let c=config("postgres://u:p@localhost/db?sslmode=disable","require",1000,"test").unwrap();
  assert_eq!(c.get_ssl_mode(),SslMode::Require);
  assert!(roots("verify-full",None).is_err());
  assert!(config("http://localhost/db","require",1000,"test").is_err());
 }
}

// Telegram uses the startup parameter just as the previous pg driver did.
 // Preserve other startup options; the explicit reporting budget comes last.
 pub(crate) fn telegram_startup_timeout(cfg:&mut Config,statement_ms:u64)->Result<()>{
  if !(1..=5000).contains(&statement_ms){return Err("invalid Telegram statement timeout".into())}
  let options=format!("{} -c statement_timeout={statement_ms}",cfg.get_options().unwrap_or(""));
  cfg.options(options.trim_start());
  Ok(())
 }
pub struct RuntimeDb{config:Config,mode:String,ca:Option<std::path::PathBuf>,statement_ms:u64}
fn env_value(key:&str)->Option<String>{std::env::var(key).ok().filter(|v|!v.trim().is_empty())}
pub fn env_integer(key:&str,default:u64,min:u64,max:u64)->Result<u64>{
 let value=match env_value(key){Some(raw)=>raw.parse::<u64>().map_err(|_|format!("invalid {key}"))?,None=>default};
 if !(min..=max).contains(&value){return Err(format!("invalid {key}").into())}
 Ok(value)
}
impl RuntimeDb{
 pub fn from_env(application:&str)->Result<Self>{
  let url=env_value("DATABASE_URL").ok_or("DATABASE_URL required")?;
  let mode=env_value("DATABASE_SSL_MODE").unwrap_or_else(||"require".into());
  let ca=env_value("DATABASE_CA_CERT_PATH").map(std::path::PathBuf::from);
  if mode=="verify-full"{
   roots(&mode,ca.as_deref())?;
  }else if ca.is_some(){return Err("DATABASE_CA_CERT_PATH requires verify-full".into())}
  let timeout=env_integer("DATABASE_CONNECTION_TIMEOUT_MS",5000,1,120000)?;
  let statement_ms=env_integer("DATABASE_STATEMENT_TIMEOUT_MS",30000,1,i32::MAX as u64)?;
  let config=config(&url,&mode,timeout,application)?;
  Ok(Self{config,mode,ca,statement_ms})
 }
 // Telegram uses its own least-privilege role and a five-second reporting
 // statement budget. The worker's configuration remains unchanged.
 pub fn telegram_from_env(profile:crate::runtime_profile::Profile)->Result<Self>{
  let mut db=Self::from_env("atodotren-telegram")?;
  db.statement_ms=env_integer("DATABASE_STATEMENT_TIMEOUT_MS",5000,1,i32::MAX as u64)?.min(5000);
  if profile.production(){
   validate_neon_role(&db.config,&db.mode,"atodotren_telegram")?;
  }else{
   if cfg!(feature="production-candidate")||db.mode!="disable"||db.config.get_dbname()!=Some("atodotren_audit")||
      db.config.get_user()!=Some("atodotren_telegram")||
      !matches!(db.config.get_hosts(),[Host::Tcp(h)] if h=="127.0.0.1")||
      db.config.get_hostaddrs().iter().any(|a|!a.is_loopback()){
    return Err("Telegram audit requires local disposable reporting database".into())
   }
  }
  Ok(db)
 }
 pub fn connect(&self)->Result<Client>{
  connect(&self.config,&self.mode,self.ca.as_deref(),self.statement_ms)
 }
 pub fn connect_telegram(&self)->Result<Client>{
  let mut cfg=self.config.clone();
  telegram_startup_timeout(&mut cfg,self.statement_ms)?;
  open_session(&cfg,&self.mode,self.ca.as_deref())
 }
 pub fn require_profile(&self,profile:crate::runtime_profile::Profile)->Result<()>{
  if !profile.production(){return self.require_audit_target()}
  validate_neon(&self.config,&self.mode)
 }
 pub fn require_audit_target(&self)->Result<()>{
  let c=&self.config;
  if c.get_dbname()!=Some("atodotren_audit")||c.get_user()!=Some("atodotren_worker")||
    c.get_hosts().len()!=1||!matches!(&c.get_hosts()[0],Host::Tcp(h) if h=="localhost"||h=="127.0.0.1")||
    c.get_hostaddrs().iter().any(|a|!a.is_loopback()){return Err("native service candidate permits only the disposable audit database".into())}
  Ok(())
 }
}

fn validate_neon(c:&Config,mode:&str)->Result<()>{validate_neon_role(c,mode,"atodotren_worker")}
fn validate_neon_role(c:&Config,mode:&str,role:&str)->Result<()>{
 let direct_neon=matches!(c.get_hosts(),[Host::Tcp(h)] if h.ends_with(".neon.tech")&&!h.split('.').next().unwrap_or("").ends_with("-pooler"));
 if !direct_neon||!c.get_hostaddrs().is_empty()||c.get_user()!=Some(role)||
    c.get_dbname().is_none_or(|d|d.is_empty()||d=="atodotren_audit")||!matches!(mode,"require"|"verify-full")||
    c.get_ssl_mode()!=SslMode::Require{
  return Err(format!("production candidate requires a direct Neon TLS endpoint and the {role} login").into())
 }
 Ok(())
}
#[cfg(test)]
mod profile_tests{
 use super::*;
 #[test]fn telegram_startup_budget_preserves_options(){
  let mut cfg=Config::new();
  cfg.options("-c lock_timeout=1500 -c statement_timeout=0");
  telegram_startup_timeout(&mut cfg,5000).unwrap();
  assert_eq!(cfg.get_options(),Some("-c lock_timeout=1500 -c statement_timeout=0 -c statement_timeout=5000"));
  assert!(telegram_startup_timeout(&mut cfg,5001).is_err());
 }
 #[test]fn telegram_neon_contract(){
  for (host,user,mode,allowed) in [("ep-test.eu-west-2.aws.neon.tech","atodotren_telegram","require",true),("ep-test-pooler.eu-west-2.aws.neon.tech","atodotren_telegram","require",false),("ep-test.eu-west-2.aws.neon.tech","atodotren_worker","require",false),("ep-test.eu-west-2.aws.neon.tech","atodotren_telegram","disable",false),("127.0.0.1","atodotren_telegram","require",false)]{
   let c=config(&format!("postgresql://{user}:placeholder@{host}/example"),mode,5000,"test").unwrap();
   assert_eq!(validate_neon_role(&c,mode,"atodotren_telegram").is_ok(),allowed);
  }
 }
 #[test]fn neon_contract(){
  for (url,mode,allowed) in [
   ("postgresql://atodotren_worker:p@ep-test.eu-west-2.aws.neon.tech/db?sslmode=require","require",true),
   ("postgresql://atodotren_worker:p@ep-test-pooler.eu-west-2.aws.neon.tech/db","require",false),
   ("postgresql://atodotren_worker:p@ep-test.eu-west-2.aws.neon.tech/db","disable",false),
   ("postgresql://atodotren_worker:p@ep-test.eu-west-2.aws.neon.tech.invalid/db","require",false),
   ("postgresql://postgres:p@ep-test.eu-west-2.aws.neon.tech/db","require",false),
   ("postgresql://atodotren_worker:p@127.0.0.1/atodotren_audit","require",false)
  ]{
   let c=config(url,mode,5000,"test").unwrap();assert_eq!(validate_neon(&c,mode).is_ok(),allowed);
  }
 }
}
