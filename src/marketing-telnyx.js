// Telnyx transport and privacy-minimising intake pilot. No production auto-send.
import { createHmac, createPublicKey, verify, randomUUID } from 'node:crypto';

const nummer = s => typeof s === 'string' && /^\+[1-9]\d{6,14}$/.test(s);
const fout = (s,statuscode=400) => Object.assign(new Error(s),{statuscode});
const hmac = (key,s) => createHmac('sha256',key).update(s).digest('hex');
const EVENTS='marketing_telnyx_test_events';

export function telnyxConfig(env=process.env){
  if(env.MARKETING_TELNYX_WEBHOOK!=='1'||!nummer(env.TELNYX_WHATSAPP_NUMBER)||
    !nummer(env.TELNYX_TEST_RECIPIENT)||env.TELNYX_TEST_RECIPIENT===env.TELNYX_WHATSAPP_NUMBER||
    (env.WHATSAPP_PSEUDONYM_KEY||'').length<32)return null;
  let key;
  try {
    const raw=Buffer.from(env.TELNYX_WEBHOOK_PUBLIC_KEY||'','base64');
    if(raw.length!==32)return null;
    key=createPublicKey({key:Buffer.concat([Buffer.from('302a300506032b6570032100','hex'),raw]),type:'spki',format:'der'});
  } catch{return null;}
  return {key,number:env.TELNYX_WHATSAPP_NUMBER,testRecipient:env.TELNYX_TEST_RECIPIENT,
    pseudonym:env.WHATSAPP_PSEUDONYM_KEY,token:env.MARKETING_TELNYX_TEST_SEND==='1'?env.TELNYX_API_KEY:null};
}

export function telnyxSignature(raw,headers,config,now=Date.now()){
  const timestamp=headers['telnyx-timestamp'], sig=headers['telnyx-signature-ed25519'];
  if(!config?.key||typeof timestamp!=='string'||!/^\d{10}$/.test(timestamp)||
    Math.abs(now/1000-Number(timestamp))>300||typeof sig!=='string')return false;
  try{const b=Buffer.from(sig,'base64');return b.length===64&&verify(null,Buffer.concat([Buffer.from(timestamp+'|'),raw]),config.key,b);}
  catch{return false;}
}

// No generative model, no external processing and no free-text retention.
// Only an explicit menu response changes procedure; ambiguity goes to a human.
const MENU='Hallo! Ik ben de digitale assistent van NuBeslist. Wij kijken gratis naar de datum waarop UWV zou beslissen. Stuur geen BSN, medische gegevens of brief in deze chat. Waarover gaat het? Antwoord met 1 WIA-aanvraag, 2 WIA-herbeoordeling, 3 bezwaar, 4 Ziektewet, of 5 medewerker.';
const BRIEF='Heb je een brief van UWV met een datum waarop je een beslissing zou krijgen? Antwoord met 1 ja, 2 nee, 3 weet ik niet.';
const HANDOFF='Een medewerker kijkt met je mee. Je hoeft nu niets meer te sturen. Deel geen medische gegevens in deze chat.';
const UPLOAD='Bedankt. Een medewerker helpt je de brief veilig te delen. Daarna bekijken we de beslisdatum. Je zit nergens aan vast.';
const GEEN='Geen probleem. Een medewerker helpt je uitzoeken welke brief nodig is.';
const norm = s => typeof s==='string'?s.trim().toLowerCase().replace(/[.!?]+$/,''):'';

export function agentStap(staat='nieuw',invoer='',media=false){
  if(!['nieuw','procedure','brief','overdracht','gestopt'].includes(staat))throw fout('Onbekende testfase.');
  const s=norm(invoer);
  if(staat==='gestopt'||/^(stop|afmelden|geen berichten|niet meer reageren)$/.test(s))return {staat:'gestopt',tekst:null};
  if(staat==='overdracht')return {staat,tekst:null};
  if(media||/^(medewerker|mens|persoon|5)$/.test(s))return {staat:'overdracht',tekst:HANDOFF};
  if(staat==='nieuw')return {staat:'procedure',tekst:MENU};
  if(staat==='procedure'){
    const p=new Map([['1','wia-aanvraag'],['wia-aanvraag','wia-aanvraag'],['wia aanvraag','wia-aanvraag'],['2','wia-herbeoordeling'],['wia herbeoordeling','wia-herbeoordeling'],['wia-herbeoordeling','wia-herbeoordeling'],['3','overig'],['bezwaar','overig'],['4','ziektewet'],['ziektewet','ziektewet']]).get(s);
    // Bezwaar is not necessarily medical; no automatic qualification.
    if(!p||p==='overig')return {staat:'overdracht',tekst:HANDOFF};
    return {staat:'brief',procedure:p,tekst:BRIEF};
  }
  if(['1','ja','ja die heb ik'].includes(s))return {staat:'overdracht',tekst:UPLOAD,briefBeschikbaar:true};
  if(['2','nee','3','weet ik niet','weet niet'].includes(s))return {staat:'overdracht',tekst:GEEN};
  return {staat:'overdracht',tekst:HANDOFF};
}

export async function telnyxStuur(config,recipient,tekst,fetchFn=fetch){
  if(!config?.token||recipient!==config.testRecipient||!nummer(recipient)||!tekst)return false;
  const r=await fetchFn('https://api.telnyx.com/v2/messages/whatsapp',{
    method:'POST',redirect:'error',headers:{Authorization:'Bearer '+config.token,'Content-Type':'application/json'},
    body:JSON.stringify({from:config.number,to:recipient,whatsapp_message:{type:'text',text:{body:tekst,preview_url:false}}}),
    signal:AbortSignal.timeout(6000)
  });
  if(!r.ok)throw fout('Testbericht niet geaccepteerd.',502);
  return true; // accepted, not evidence of delivery
}

// Redis preview: claim each incoming message atomically before an outbound
// request. No ambiguous send is retried. Other contacts remain excluded.
const TTL=7*24*60*60;
async function redisTest(opslag,p,echo,id,event,contact,config,fetchFn,now){
  const events='telnyx-test-event',states='telnyx-test-state';
  const eventRev=randomUUID();
  if(!await opslag.marketingCAS(events,event,null,{rev:eventRev,status:'gereserveerd'},TTL))return {verwerkt:false,dubbel:true};
  let status='concurrent-handoff';
  // Echo takes priority and retries CAS on contention; regular messages are
  // not replayed after a concurrency conflict. No last-writer-wins state.
  for(let i=0;i<(echo?4:1);i++){
    const old=await opslag.marketingTemp(states,id);
    const next=echo?{staat:'overdracht',tekst:null}:agentStap(old?.staat||'nieuw',p.body?.text?.body,p.body?.type!=='text'&&!p.body?.text);
    const {tekst,...structuur}=next;
    const rev=randomUUID();
    if(!await opslag.marketingCAS(states,id,old?.rev||null,{...old,...structuur,rev,op:new Date(now).toISOString()},TTL))continue;
    status='preview';
    if(tekst&&config.token){
      // A late manual echo can still race an external API call. Provider E2E
      // acceptance required before real contacts are supported.
      const current=await opslag.marketingTemp(states,id);
      if(current?.rev!==rev)status='handmatig-overgenomen';
      else try{if(await telnyxStuur(config,contact,tekst,fetchFn))status='api-geaccepteerd';}catch{status='onzeker-niet-herhalen';}
    }
    break;
  }
  await opslag.marketingCAS(events,event,eventRev,{rev:randomUUID(),status},TTL);
  return {verwerkt:true,status};
}

// Local file preview remains serialized within a single process; production
// serverless send requires the Redis atomic path above.
let ketting=Promise.resolve();
export function ontvangTelnyx(opslag,raw,headers,config,fetchFn=fetch,now=Date.now()){
  if(!telnyxSignature(raw,headers,config,now))throw fout('Onbevoegd.',403);
  let d;try{d=JSON.parse(raw.toString('utf8')).data;}catch{throw fout('Ongeldige payload.');}
  const p=d?.payload;
  if(!['message.received','message.echo'].includes(d?.event_type)||p?.type!=='WHATSAPP')return Promise.resolve({verwerkt:false});
  const echo=d.event_type==='message.echo';
  const from=p?.from?.phone_number;
  const to=Array.isArray(p?.to)&&p.to.length===1?p.to[0]?.phone_number:typeof p?.to==='string'?p.to:p?.to?.phone_number;
  const contact=echo?to:from, bedrijf=echo?from:to;
  // No real customer messages or registrations in this adapter until acceptance.
  if(bedrijf!==config.number||contact!==config.testRecipient||(!echo&&p.direction!=='inbound'))return Promise.resolve({verwerkt:false});
  if(typeof p.id!=='string'||!p.id||p.id.length>200)throw fout('Bericht-ID ontbreekt.');
  const id=hmac(config.pseudonym,'telnyx-test:'+config.number+':'+contact);
  const event=hmac(config.pseudonym,'telnyx-event:'+d.event_type+':'+p.id);
  if(opslag.soort==='redis'&&opslag.marketingCAS&&opslag.marketingTemp)return redisTest(opslag,p,echo,id,event,contact,config,fetchFn,now);
  const run=ketting.then(async()=>{
    // Only a signed synthetic/test contact can enter here. No dashboard production
    // funnel contamination: use independent collections, not LEADS.
    if(await opslag.rij(EVENTS,event))return {verwerkt:false,dubbel:true};
    const states='marketing_telnyx_test_states';
    const old=await opslag.rij(states,id);
    const next=echo?{staat:'overdracht',tekst:null}:agentStap(old?.staat||'nieuw',p.body?.text?.body,p.body?.type!=='text'&&!p.body?.text);
    await opslag.zetRij(EVENTS,event,{id:event,status:'gereserveerd',op:new Date(now).toISOString()});
    const {tekst,...structuur}=next;
    await opslag.zetRij(states,id,{...old,...structuur,id,op:new Date(now).toISOString()});
    let status='preview';
    if(tekst&&config.token){
      if(process.env.VERCEL||process.env.AWS_LAMBDA_FUNCTION_NAME)status='serverless-geblokkeerd';
      else try{if(await telnyxStuur(config,contact,tekst,fetchFn))status='api-geaccepteerd';}catch{status='onzeker-niet-herhalen';}
    }
    await opslag.zetRij(EVENTS,event,{id:event,status,op:new Date(now).toISOString()});
    return {verwerkt:true,status};
  });
  ketting=run.catch(()=>{});
  return run;
}
