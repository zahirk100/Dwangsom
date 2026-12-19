import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHmac, randomBytes, generateKeyPairSync, sign } from 'node:crypto';
import { codeVoor } from '../src/totp.js';

test('local HTTP integration: real login + TOTP, isolated intake, signed webhook',async()=>{
  const dataDir=await mkdtemp(path.join(tmpdir(),'nb-marketing-test-'));
  // Explicitly prevent access to any remotely configured database.
  for(const key of ['KV_REST_API_URL','KV_REST_API_TOKEN','UPSTASH_REDIS_REST_URL','UPSTASH_REDIS_REST_TOKEN','REDIS_REST_URL','REDIS_REST_TOKEN','VERCEL','AWS_LAMBDA_FUNCTION_NAME','BEHEER_OPEN'])delete process.env[key];
  Object.assign(process.env,{DATA_DIR:dataDir,SESSIE_GEHEIM:randomBytes(32).toString('hex'),MARKETING_INTAKE:'1',MARKETING_WHATSAPP_WEBHOOK:'1',WHATSAPP_PHONE_ID:'123',WHATSAPP_APP_SECRET:'test-secret',WHATSAPP_VERIFY_TOKEN:'test-verifier',WHATSAPP_PSEUDONYM_KEY:randomBytes(32).toString('hex')});
  const keys=generateKeyPairSync('ed25519');
  Object.assign(process.env,{MARKETING_TELNYX_WEBHOOK:'1',TELNYX_WHATSAPP_NUMBER:'+15550100001',TELNYX_TEST_RECIPIENT:'+15550100002',TELNYX_WEBHOOK_PUBLIC_KEY:keys.publicKey.export({type:'spki',format:'der'}).subarray(-32).toString('base64')});
  delete process.env.MARKETING_TELNYX_TEST_SEND;
  const mod=await import('../server.js');
  const server=await mod.start(0);
  try{
    const base='http://127.0.0.1:'+server.address().port;
    let cookie='';
    const req=(url,method='GET',body)=>fetch(base+url,{method,headers:{...(cookie?{Cookie:cookie}:{}),...(body?{'Content-Type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});
    assert.equal((await req('/api/beheer/marketing')).status,401);
    assert.equal((await req('/api/beheer/marketing/briefcheck?id=fake')).status,401);
    assert.equal((await req('/api/marketing-briefcheck','POST',{actie:'controle',token:'fake'})).status,404);
    assert.equal((await req('/briefcheck')).status,200);
    assert.equal((await req('/api/taken/marketing-meta')).status,404);
    const email='admin@example.invalid',wachtwoord='Fictieve-Test-2026!a';
    const admin=await req('/api/beheer/eerste-beheerder','POST',{email,naam:'Test',wachtwoord});
    assert.equal(admin.status,201);cookie=admin.headers.get('set-cookie').split(';')[0];
    assert.equal((await req('/api/beheer/marketing')).status,401);
    const setup=await req('/api/beheer/tweefactor/start','POST',{});
    assert.equal(setup.status,200);const {geheim}=await setup.json();
    assert.equal((await req('/api/beheer/tweefactor/bevestig','POST',{code:codeVoor(geheim)})).status,200);
    // Manual-only production path: no provider credentials or activation needed.
    delete process.env.MARKETING_INTAKE;
    const manual=await req('/api/beheer/marketing');
    assert.equal(manual.status,200);
    const readiness=await manual.json();
    assert.equal(readiness.whatsappGereed,false);
    assert.equal(readiness.telnyxTestGereed,false);
    assert.equal(readiness.metaGereed,false);
    assert.equal(readiness.briefcheckGereed,false);
    assert.equal((await req('/api/beheer/marketing/meta-import','POST',{})).status,503);
    process.env.MARKETING_INTAKE='0';
    assert.equal((await req('/api/beheer/marketing')).status,503);
    delete process.env.MARKETING_INTAKE;
    const nieuw=await req('/api/beheer/marketing/intakes','POST',{bron:'meta',adId:'456'});
    assert.equal(nieuw.status,201);const {id}=await nieuw.json();
    const protocol=await req('/api/beheer/marketing/intake-actie','POST',{id,keuze:'wia-aanvraag'});
    assert.equal(protocol.status,200);assert.equal((await protocol.json()).staat,'brief');
    assert.equal((await req('/api/beheer/marketing/intakes','PATCH',{id,actie:'stap',stap:'geschikt'})).status,409);
    assert.equal((await req('/api/beheer/marketing/intakes','PATCH',{id,actie:'stap',stap:'brief-ontvangen'})).status,200);
    assert.equal((await req('/api/beheer/marketing/intakes','PATCH',{id,actie:'stap',stap:'geschikt'})).status,200);
    const link=await req('/api/beheer/marketing/link','POST',{id});assert.equal(link.status,201);
    assert((await link.json()).url.includes('/aanmelden?t='));
    assert.equal((await req('/api/beheer/marketing')).status,200);
    process.env.MARKETING_INTAKE='1';
    const raw=JSON.stringify({object:'whatsapp_business_account',entry:[{changes:[{field:'messages',value:{metadata:{phone_number_id:'123'},messages:[{from:'31600000000',id:'msg-test',referral:{source_type:'ad',source_id:'456'}}]}}]}]});
    const sig='sha256='+createHmac('sha256','test-secret').update(raw).digest('hex');
    const webhook=()=>fetch(base+'/api/whatsapp-webhook',{method:'POST',headers:{'Content-Type':'application/json','X-Hub-Signature-256':sig},body:raw});
    assert.equal((await webhook()).status,200);assert.equal((await webhook()).status,200);
    const sim=await req('/api/beheer/marketing/agent-preview','POST',{staat:'nieuw',invoer:'Hallo'});
    assert.equal(sim.status,200);assert.equal((await sim.json()).staat,'procedure');
    const t=String(Math.floor(Date.now()/1000));
    const telraw=JSON.stringify({data:{event_type:'message.received',payload:{id:'test-telnyx',direction:'inbound',type:'WHATSAPP',from:{phone_number:'+15550100002'},to:[{phone_number:'+15550100001'}],body:{type:'text',text:{body:'fictief'}}}}});
    const telheaders={'Content-Type':'application/json','telnyx-timestamp':t,'telnyx-signature-ed25519':sign(null,Buffer.from(t+'|'+telraw),keys.privateKey).toString('base64')};
    assert.equal((await fetch(base+'/api/telnyx-whatsapp-webhook',{method:'POST',headers:telheaders,body:telraw})).status,200);
    assert.equal((await fetch(base+'/api/telnyx-whatsapp-webhook',{method:'POST',headers:telheaders,body:telraw+' '})).status,403);
    const data=await (await req('/api/beheer/marketing')).json();
    assert.equal(data.intakes.length,2);
    assert(!JSON.stringify(data).includes('31600000000'));
  }finally{
    await new Promise(resolve=>server.close(resolve));await rm(dataDir,{recursive:true,force:true});
  }
});

