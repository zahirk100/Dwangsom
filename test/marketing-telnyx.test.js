import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { telnyxConfig, telnyxSignature, ontvangTelnyx, agentStap, telnyxStuur } from '../src/marketing-telnyx.js';
const {publicKey,privateKey}=generateKeyPairSync('ed25519');
const env={MARKETING_TELNYX_WEBHOOK:'1',TELNYX_WHATSAPP_NUMBER:'+15550100001',TELNYX_TEST_RECIPIENT:'+15550100002',WHATSAPP_PSEUDONYM_KEY:'x'.repeat(40),TELNYX_WEBHOOK_PUBLIC_KEY:publicKey.export({type:'spki',format:'der'}).subarray(-32).toString('base64')};
const config=telnyxConfig(env);
function event({contact=env.TELNYX_TEST_RECIPIENT,id='msg-test',echo=false,text='hallo', seconds=0}={}){
  const ts=String(Math.floor(Date.now()/1000)+seconds);
  const raw=Buffer.from(JSON.stringify({data:{event_type:echo?'message.echo':'message.received',payload:{id,type:'WHATSAPP',direction:echo?'outbound':'inbound',from:{phone_number:echo?env.TELNYX_WHATSAPP_NUMBER:contact},to:[{phone_number:echo?contact:env.TELNYX_WHATSAPP_NUMBER}],body:{type:'text',text:{body:text}}}}}));
  const headers={'telnyx-timestamp':ts,'telnyx-signature-ed25519':sign(null,Buffer.concat([Buffer.from(ts+'|'),raw]),privateKey).toString('base64')};
  return {raw,headers};
}
function db(){const m=new Map();return {m,rij:async(c,i)=>m.get(c+':'+i),zetRij:async(c,i,r)=>m.set(c+':'+i,r)};}
test('intake asks one concrete question; no medical inference or acceptance',()=>{
  let r=agentStap('nieuw','hallo');assert.equal(r.staat,'procedure');
  r=agentStap(r.staat,'2');assert.equal(r.procedure,'wia-herbeoordeling');
  r=agentStap(r.staat,'ja');assert.equal(r.staat,'overdracht');assert.equal(r.briefBeschikbaar,true);
  assert.equal(agentStap(r.staat,'meer informatie').tekst,null);
  assert.equal(agentStap('procedure','bezwaar').staat,'overdracht');
  assert.equal(agentStap('brief','stop').staat,'gestopt');
  assert.equal(agentStap('nieuw','',true).staat,'overdracht');
});
test('signature exact bytes, fresh timestamp, required test config',()=>{
  const {raw,headers}=event();assert.equal(telnyxSignature(raw,headers,config),true);
  assert.equal(telnyxSignature(Buffer.concat([raw,Buffer.from(' ')]),headers,config),false);
  const stale=event({seconds:-301});assert.equal(telnyxSignature(stale.raw,stale.headers,config),false);
  assert.equal(telnyxConfig({...env,TELNYX_TEST_RECIPIENT:''}),null);
});
test('webhook ignores other contacts and deduplicates test events without raw content',async()=>{
  const opslag=db();
  const other=event({contact:'+15550100003'});assert.deepEqual(await ontvangTelnyx(opslag,other.raw,other.headers,config),{verwerkt:false});assert.equal(opslag.m.size,0);
  const e=event({text:'fictieve medische tekst'});assert.equal((await ontvangTelnyx(opslag,e.raw,e.headers,config)).status,'preview');
  assert.equal((await ontvangTelnyx(opslag,e.raw,e.headers,config)).dubbel,true);
  const echo=event({id:'manual',echo:true});await ontvangTelnyx(opslag,echo.raw,echo.headers,config);
  assert.ok([...opslag.m.values()].some(r=>r.staat==='overdracht'));
  const all=JSON.stringify([...opslag.m.entries()]);assert.ok(!all.includes('fictieve medische tekst'));assert.ok(!all.includes(env.TELNYX_TEST_RECIPIENT));
});
test('transport never sends without explicit test switch or to any other number',async()=>{
  let calls=0;
  const fake=async(url,opt)=>{calls++;assert.equal(url,'https://api.telnyx.com/v2/messages/whatsapp');assert.equal(JSON.parse(opt.body).to,env.TELNYX_TEST_RECIPIENT);return {ok:true};};
  assert.equal(await telnyxStuur(config,env.TELNYX_TEST_RECIPIENT,'test',fake),false);
  const active=telnyxConfig({...env,MARKETING_TELNYX_TEST_SEND:'1',TELNYX_API_KEY:'fake'});
  assert.equal(await telnyxStuur(active,'+15550100003','test',fake),false);
  assert.equal(await telnyxStuur(active,env.TELNYX_TEST_RECIPIENT,'test',fake),true);
  assert.equal(calls,1);
});
test('Redis test adapter claims exactly once across parallel retries',async()=>{
  const keys=new Map();let calls=0;
  const opslag={soort:'redis',marketingTemp:async(s,i)=>keys.get(s+':'+i),
    marketingCAS:async(s,i,prev,next)=>{
      const key=s+':'+i;
      if((keys.get(key)?.rev||null)!==prev)return false;
      keys.set(key,next);return true;
    }};
  const active=telnyxConfig({...env,MARKETING_TELNYX_TEST_SEND:'1',TELNYX_API_KEY:'fake'});
  const e=event({id:'redis-test'});
  const result=await Promise.all([1,2,3].map(()=>ontvangTelnyx(opslag,e.raw,e.headers,active,async()=>{calls++;return {ok:true};})));
  assert.equal(calls,1);
  assert.equal(result.filter(r=>r.dubbel).length,2);
  assert.equal(result.filter(r=>r.status==='api-geaccepteerd').length,1);
});
