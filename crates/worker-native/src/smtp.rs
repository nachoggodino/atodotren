//! SMTP notification transport. Audit entrypoints accept only loopback hosts.
//! STARTTLS is mandatory unless an explicitly selected plaintext test fixture
//! is used. Secrets and server replies must never be logged.
use lettre::{Message,SmtpTransport,Transport,message::Mailbox,transport::smtp::{authentication::Credentials,client::{Certificate,Tls,TlsParameters}}};
use std::time::Duration;
use serde_json::{Value,json};
type Result<T>=std::result::Result<T,Box<dyn std::error::Error>>;
pub struct Smtp{mailer:SmtpTransport,from:Mailbox,to:Vec<Mailbox>}
impl Smtp{
 fn new(host:&str,port:u16,secure:bool,user:Option<String>,password:Option<String>,from:&str,to:&str,plaintext_audit:bool,profile:crate::runtime_profile::Profile,audit_ca:Option<&std::path::Path>)->Result<Self>{
  if !profile.production()&&host!="127.0.0.1"&&host!="localhost"{return Err("only loopback SMTP is permitted in audit mode".into())}
  if user.is_some()!=password.is_some(){return Err("SMTP_USER and SMTP_PASSWORD must be configured together".into())}
  if plaintext_audit&&(profile.production()||secure||user.is_some()){return Err("plaintext fixture cannot use TLS or credentials".into())}
  let from:Mailbox=from.parse().map_err(|_|"invalid SMTP_FROM")?;
  // The supported native contract is a comma-separated list of bare
  // mailboxes. Reject malformed or quoted-comma inputs rather than guessing.
  let to=to.split(',').map(|s|s.trim().parse::<Mailbox>().map_err(|_|"invalid SMTP_TO")).collect::<std::result::Result<Vec<_>,_>>()?;
  if to.is_empty()||to.len()>32{return Err("invalid SMTP recipient count".into())}
  if audit_ca.is_some()&&(profile.production()||plaintext_audit){return Err("custom SMTP fixture CA only allowed for TLS audit".into())}
  let builder=if let Some(path)=audit_ca{
   let cert=Certificate::from_pem(&std::fs::read(path)?)?;
   let tls=TlsParameters::builder(host.to_owned()).add_root_certificate(cert).build()?;
   SmtpTransport::builder_dangerous(host).tls(if secure{Tls::Wrapper(tls)}else{Tls::Required(tls)})
  }else if plaintext_audit{SmtpTransport::builder_dangerous(host)}
   else if secure{SmtpTransport::relay(host).map_err(|_|"SMTP TLS initialization failed")?}
   else{SmtpTransport::starttls_relay(host).map_err(|_|"SMTP TLS initialization failed")?};
  let mut builder=builder.port(port).timeout(Some(Duration::from_secs(10)));
  if let (Some(u),Some(p))=(user,password){builder=builder.credentials(Credentials::new(u,p));}
  Ok(Self{mailer:builder.build(),from,to})
 }
 pub fn from_env(profile:crate::runtime_profile::Profile)->Result<Option<Self>>{
  let env=|key:&str|std::env::var(key).ok().filter(|v|!v.trim().is_empty());
  let user=env("SMTP_USER");
  // Password whitespace is significant; match TS config instead of trimming it.
  let password=std::env::var("SMTP_PASSWORD").ok().filter(|v|!v.is_empty());
  if user.is_some()!=password.is_some(){return Err("SMTP_USER and SMTP_PASSWORD must be configured together".into())}
  let Some(host)=env("SMTP_HOST")else{
   if user.is_some()||env("SMTP_FROM").is_some()||env("SMTP_TO").is_some(){return Err("incomplete SMTP configuration: SMTP_HOST required".into())}
   return Ok(None)
  };
  let port=crate::db_connection::env_integer("SMTP_PORT",587,1,65535)? as u16;
  let secure=match env("SMTP_SECURE").as_deref(){None|Some("false")=>false,Some("true")=>true,_=>return Err("invalid SMTP_SECURE".into())};
  let plaintext=match env("ATODOTREN_AUDIT_SMTP_PLAINTEXT").as_deref(){None|Some("false")=>false,Some("true")=>true,_=>return Err("invalid SMTP audit flag".into())};
  Ok(Some(Self::new(host.trim(),port,secure,user,password,&env("SMTP_FROM").ok_or("SMTP_FROM required")?,&env("SMTP_TO").ok_or("SMTP_TO required")?,plaintext,profile,None)?))
 }
 pub fn deliver(&self,observation:&Value,recovery:bool)->bool{
  let Some(title)=observation["title"].as_str()else{return false};
  let Some(body)=observation["body"].as_str()else{return false};
  let subject=format!("[Atodotren] {title}{}",if recovery{" recovered"}else{""});
  let mut builder=Message::builder().from(self.from.clone()).subject(subject);
  for recipient in &self.to{builder=builder.to(recipient.clone());}
  match builder.body(body.to_owned()){Ok(message)=>self.mailer.send(&message).is_ok(),Err(_)=>false}
 }
}
pub fn run(f:&Value)->Result<Value>{
 let host=f["host"].as_str().ok_or("host")?;
 let port:u16=f["port"].as_u64().ok_or("port")?.try_into()?;
 let transport=Smtp::new(host,port,f["secure"]==true,f["user"].as_str().map(str::to_owned),f["password"].as_str().map(str::to_owned),"sender@example.invalid","receiver@example.invalid",f["plaintextAudit"]==true,crate::runtime_profile::Profile::Audit,f["ca"].as_str().map(std::path::Path::new))?;
 let mut out=vec![];
 for m in f["messages"].as_array().ok_or("messages")?{out.push(json!(transport.deliver(m,m["recovery"]==true)));}
 Ok(json!(out))
}
