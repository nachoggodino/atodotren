import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TelegramBotApi } from '../../apps/worker/dist/telegram-transport.js';

const output=resolve('rust-telegram-report');
const binary=resolve('crates/worker-native/target/release/atodotren-native');
const self=fileURLToPath(import.meta.url);
const fixtureToken='fake-token';
const startup={op:'startup'};
const poll=offset=>({op:'poll',offset,timeout:25});
const send=(text,options={})=>({op:'send',text,options});
const callback=id=>({op:'callback',id});
const err=(name,status=null,errorCode=null,retryAfterSeconds=null)=>({error:{name,status,errorCode,retryAfterSeconds}});
const ok=value=>({ok:value});
const update={update_id:100,message:{message_id:10,from:{id:101},chat:{id:202,type:'private'},text:'/status'}};
const buttons=[[{text:'C1',callback_data:'fixture'}]];
const commands=['status','daily','line','station','trains','train','incidents','resources','pilot','help'];
const expectedDescriptions=['Current ingestion and incident status','Daily functional and technical summary',
  'One line summary','One station summary','Active trains on a line','Current or recent train status',
  'Open and recent incident episodes','Resource and storage status','Evidence pilot progress','Command syntax and examples'];

async function nodeChild(file){
  const fixture=JSON.parse(readFileSync(file,'utf8'));
  const base=new URL(fixture.base);
  assert.equal(base.protocol,'http:');assert.equal(base.hostname,'127.0.0.1');
  const api=new TelegramBotApi({token:fixtureToken,baseUrl:fixture.base});
  const result=[],started=performance.now();
  for(const a of fixture.actions){
    const chat=a.chatId??'202';
    try{
      let value=null;
      switch(a.op){
        case 'startup':await api.assertLongPollingAvailable();await api.registerCommands(chat);break;
        case 'poll':value=await api.getUpdates(a.offset,a.timeout);break;
        case 'send':value=await api.sendMessage(chat,a.text,a.options);break;
        case 'callback':await api.answerCallbackQuery(a.id);break;
        default:throw Error('unknown action');
      }
      result.push(ok(value));
    }catch(error){result.push(err(error.name,error.status??null,error.errorCode??null,error.retryAfterSeconds??null));}
  }
  console.log(JSON.stringify({workMs:performance.now()-started,result}));
}
async function run(runtime,file,tag,command='telegram-transport'){
  const time=join(output,tag+'.time');
  const args=runtime==='rust'?[binary,command,file,'1']:[process.execPath,self,'--child',file];
  const r=await new Promise((resolve,reject)=>{
    const child=spawn('/usr/bin/time',['-f','%U %S %M %e','-o',time,...args]);
    const stdout=[],stderr=[];
    const timer=setTimeout(()=>child.kill('SIGKILL'),90_000);
    child.stdout.on('data',d=>stdout.push(d));child.stderr.on('data',d=>stderr.push(d));
    child.on('error',reject);child.on('close',status=>{clearTimeout(timer);resolve({status,stdout:Buffer.concat(stdout).toString(),stderr:Buffer.concat(stderr).toString()});});
  });
  assert.equal(r.status,0,r.stderr);
  const {result,workMs}=JSON.parse(r.stdout);
  const [user,system,rss,wall]=readFileSync(time,'utf8').trim().split(/\s+/).map(Number);
  assert.ok([user,system,rss,wall,workMs].every(Number.isFinite));
  return {result,workMs,cpuMs:(user+system)*1000,rssMiB:rss/1024,wallMs:wall*1000};
}
function assertWire(calls,actions){
  const expected=[];
  for(const a of actions){
    if(a.op==='startup'){
      expected.push(['getWebhookInfo',{}],['deleteMyCommands',{scope:{type:'default'}}],
        ['setMyCommands',{scope:{type:'chat',chat_id:a.chatId??'202'},commands:commands.map((command,i)=>({command,description:expectedDescriptions[i]}))}]);
    }else if(a.op==='poll'){
      expected.push(['getUpdates',{offset:a.offset,limit:50,timeout:a.timeout,allowed_updates:['message','callback_query']}]);
    }else if(a.op==='callback'){
      expected.push(['answerCallbackQuery',{callback_query_id:a.id}]);
    }else if(a.op==='send'&&a.text.length<=4000){
      const o=a.options??{};
      expected.push(['sendMessage',{chat_id:a.chatId??'202',text:a.text,disable_notification:o.disableNotification??false,
        ...(o.parseMode?{parse_mode:o.parseMode}:{}),...(o.buttons?{reply_markup:{inline_keyboard:o.buttons}}:{})}]);
    }
  }
  assert.deepEqual(calls,expected,'complete Bot API wire contract');
}
async function report(){
  mkdirSync(output,{recursive:true});
  let calls=[],messageId=500,webhook='',redirected=0;
  const server=createServer(async(req,res)=>{
    const chunks=[];
    for await(const c of req)chunks.push(c);
    if(req.url==='/leak'){redirected++;res.end();return;}
    assert.equal(req.method,'POST');
    assert.match(req.headers['content-type'],/^application\/json/);
    const method=req.url.split('/').at(-1);
    assert.ok(req.url.startsWith('/bot'+fixtureToken+'/'));
    const body=JSON.parse(Buffer.concat(chunks).toString());calls.push([method,body]);
    const reply=(status,payload)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(payload));};
    const success=result=>reply(200,{ok:true,result});
    switch(method){
      case 'getWebhookInfo':return success({url:webhook});
      case 'deleteMyCommands':case 'setMyCommands':case 'answerCallbackQuery':return success(true);
      case 'getUpdates':return success(body.offset<=100?[update]:[]);
      case 'sendMessage':
        if(body.text==='rate-limit')return reply(429,{ok:false,error_code:429,description:'never expose this description',parameters:{retry_after:9}});
        if(body.text==='permanent')return reply(403,{ok:false,error_code:403});
        if(body.text==='retry-invalid')return reply(429,{ok:false,error_code:429,parameters:{retry_after:-1}});
        if(body.text==='malformed'){res.writeHead(502);res.end('not json');return;}
        if(body.text==='missing-result')return reply(200,{ok:true});
        if(body.text==='redirect'){res.writeHead(307,{location:'/leak'});res.end();return;}
        if(body.text==='oversize'){res.writeHead(200);res.write(' '.repeat(1024*1024));res.end(' '.repeat(1024*1024+1));return;}
        return success({message_id:messageId++});
      default:throw Error('unexpected fixture method');
    }
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  try{
    const base='http://127.0.0.1:'+server.address().port;
    const fixture=(name,actions)=>{const file=join(output,name+'.json');writeFileSync(file,JSON.stringify({base,actions}));return file;};
    const reset=()=>{calls=[];messageId=500;webhook='';redirected=0;};
    const edge=[startup,poll(42),poll(101),send('<b>Safe &amp; readable</b>',{buttons,parseMode:'HTML',disableNotification:true}),
      callback('cb'),send('rate-limit'),send('permanent'),send('retry-invalid'),send('malformed'),send('missing-result'),
      send('😀'.repeat(2001)),send('😀'.repeat(2000))];
    const expected=[ok(null),ok([update]),ok([]),ok({message_id:500}),ok(null),
      err('TelegramApiError',429,429,9),err('TelegramApiError',403,403),err('TelegramApiError',429,429),
      err('TelegramApiError',502),err('TelegramApiError',200),err('RangeError'),ok({message_id:501})];
    const file=fixture('edge',edge);
    for(const runtime of ['typescript','rust']){
      reset();const result=await run(runtime,file,'edge-'+runtime);
      assert.deepEqual(result.result,expected);assertWire(calls,edge);
      reset();webhook='https://example.invalid/webhook';
      const conflict=await run(runtime,fixture('webhook',[startup]),'webhook-'+runtime);
      assert.deepEqual(conflict.result,[err('TelegramWebhookConflictError')]);
      assert.deepEqual(calls,[['getWebhookInfo',{}]],'never remove an existing webhook automatically');
    }
    reset();
    const hardened=await run('rust',fixture('bounded',[send('redirect'),send('oversize')]),'native-bounded');
    assert.deepEqual(hardened.result,[err('TelegramApiError',307),err('TelegramResponseLimitError')]);
    assert.equal(redirected,0,'token-bearing request must never follow redirects');
    assertWire(calls,[send('redirect'),send('oversize')]);
    // Same real HTTP operations in each fresh process, with fixture CPU excluded.
    const workload=[startup],expectedWork=[ok(null)];
    let messages=500;
    for(let i=0;i<120;i++){
      workload.push(poll(i===0?42:101));expectedWork.push(ok(i===0?[update]:[]));
      if(i%10===0){
        workload.push(send('📊 <b>Report '+i+'</b>',{parseMode:'HTML',buttons}),callback('cb-'+i));
        expectedWork.push(ok({message_id:messages++}),ok(null));
      }
    }
    const benchmark=fixture('workload',workload),samples=[];
    for(let i=0;i<3;i++)for(const runtime of (i%2===0?['typescript','rust']:['rust','typescript'])){
      reset();
      const {result,...metrics}=await run(runtime,benchmark,'workload-'+i+'-'+runtime);
      assert.deepEqual(result,expectedWork);assertWire(calls,workload);
      samples.push({runtime,requests:calls.length,...metrics});
    }
    const med=(runtime,key)=>samples.filter(s=>s.runtime===runtime).map(s=>s[key]).sort((a,b)=>a-b)[1];
    const lines=['# Telegram Bot API component benchmark (loopback fixture)','',
      'Three fresh processes per runtime; 147 identical HTTP requests each. Server CPU and RAM excluded. Peak RSS includes runtime startup.',
      'This is NOT a complete telegram-ops daemon benchmark (no PostgreSQL, reporting or monitoring).','',
      '| Runtime | CPU ms | Peak RSS MiB | Wall ms |','|---|---:|---:|---:|'];
    for(const runtime of ['typescript','rust'])lines.push('| '+[runtime,med(runtime,'cpuMs').toFixed(0),med(runtime,'rssMiB').toFixed(2),med(runtime,'wallMs').toFixed(0)].join(' | ')+' |');
    const md=lines.join('\n')+'\n';writeFileSync(join(output,'report.md'),md);writeFileSync(join(output,'report.json'),JSON.stringify(samples,null,2));
    if(process.env.GITHUB_STEP_SUMMARY)appendFileSync(process.env.GITHUB_STEP_SUMMARY,md);
    console.log(md);
  }finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
}
if(process.argv[2]==='--child')await nodeChild(process.argv[3]);else await report();
