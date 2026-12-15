import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:http';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';

const output=resolve('rust-telegram-report');
const binary=resolve('crates/worker-native/target/release/atodotren-native');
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

async function run(file){
  const {stdout}=await promisify(execFile)(binary,['telegram-transport',file,'1'],{timeout:90000,maxBuffer:4*1024*1024});
  return JSON.parse(stdout).result;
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
    reset();assert.deepEqual(await run(file),expected);assertWire(calls,edge);
    reset();webhook='https://example.invalid/webhook';
    assert.deepEqual(await run(fixture('webhook',[startup])),[err('TelegramWebhookConflictError')]);
    assert.deepEqual(calls,[['getWebhookInfo',{}]],'never remove an existing webhook automatically');
    reset();
    const hardened=await run(fixture('bounded',[send('redirect'),send('oversize')]));
    assert.deepEqual(hardened,[err('TelegramApiError',307),err('TelegramResponseLimitError')]);
    assert.equal(redirected,0,'token-bearing request must never follow redirects');
    assertWire(calls,[send('redirect'),send('oversize')]);
    console.log('NATIVE TELEGRAM BOT API CONTRACT OK: complete request bodies, response errors, webhook conflict, UTF-16 limits, response cap and redirect rejection');
  }finally{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
}
await report();
