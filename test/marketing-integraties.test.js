import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { GeheugenOpslag } from '../src/opslag.js';
import { LEADS,KOSTEN } from '../src/marketing.js';
import { metaConfig, haalMetaDagkosten, importeerMeta, ontvangWhatsApp, verifieerChallenge, projecteerDossiers, intakeVolgende, INTAKE_VRAGEN, registreerIntakeKeuze } from '../src/marketing-integraties.js';
const config={account:'123',versie:'v27.0',token:'fake',campagnes:['456']};
const periode={vanaf:'2026-01-01',tot:'2026-01-02'};
const row={account_id:'123',account_currency:'EUR',campaign_id:'456',ad_id:'789',date_start:'2026-01-01',date_stop:'2026-01-01',spend:'1.23'};
const ok=data=>({ok:true,json:async()=>data});
test('read-only Meta pagination fixed origin and integer cents; repeat import replaces',async()=>{
  const db=new GeheugenOpslag();let calls=0;
  const f=async(url,opt)=>{
    assert(url.startsWith('https://graph.facebook.com/v27.0/act_123/insights?'));
    assert.equal(opt.headers.Authorization,'Bearer fake');
    assert(!url.includes('fake'));calls++;
    return calls%2===1?ok({data:[row],paging:{next:'https://untrusted.example/',cursors:{after:'x'}}}):ok({data:[{...row,date_start:'2026-01-02',date_stop:'2026-01-02',spend:'0.00'}]});
  };
  await importeerMeta(db,config,periode,f);await importeerMeta(db,config,periode,f);
  const rows=await db.rijen(KOSTEN);assert.equal(rows.length,2);assert.equal(rows[0].centen,123);assert.equal(rows[1].centen,0);
});
test('reject unrelated campaigns or currency before writing any rows',async()=>{
  const db=new GeheugenOpslag();
  await assert.rejects(importeerMeta(db,config,periode,async()=>ok({data:[row,{...row,ad_id:'456',campaign_id:'999'}]})));
  assert.equal((await db.rijen(KOSTEN)).length,0);
  await assert.rejects(haalMetaDagkosten(config,periode,async()=>ok({data:[{...row,account_currency:'USD'}]})));
  assert.equal(metaConfig({}),null);
});
test('Webhook signature required, correct number only, no raw message retained',async()=>{
  const db=new GeheugenOpslag(), cfg={geheim:'fake-secret',verify:'private-token',telefoonId:'123',sleutel:'fake-key'};
  const raw=Buffer.from(JSON.stringify({object:'whatsapp_business_account',entry:[{changes:[{field:'messages',value:{metadata:{phone_number_id:'123'},messages:[{from:'31600000000',id:'msg-1',referral:{source_type:'ad',source_id:'456'},text:{body:'fictieve medische tekst'}}]}}]}]}));
  const signature='sha256='+createHmac('sha256',cfg.geheim).update(raw).digest('hex');
  await assert.rejects(ontvangWhatsApp(db,raw,'bad',cfg));
  await ontvangWhatsApp(db,raw,signature,cfg);await ontvangWhatsApp(db,raw,signature,cfg);
  const rijen=await db.rijen(LEADS);assert.equal(rijen.length,1);assert.equal(rijen[0].adId,'456');assert(!JSON.stringify(rijen).includes('31600000000'));assert(!JSON.stringify(rijen).includes('medische tekst'));
  assert.equal(verifieerChallenge(new URLSearchParams('hub.mode=subscribe&hub.verify_token=private-token&hub.challenge=123'),cfg),'123');
  assert.equal(verifieerChallenge(new URLSearchParams('hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=123'),cfg),null);
});
test('dossier linkage requires real metadata and explicit submitted status; no eligibility inference',()=>{
  const intake={id:'a',stappen:{gesprek:'2026-01-01'}};
  const d={meta:{marketingIntakeId:'a'},referentie:'DWS-test',status:'nieuw',aangemaaktOp:'2026-01-02'};
  assert(!projecteerDossiers([intake],[],[d])[0].stappen.aangemeld);
  const geschikt={...intake,stappen:{...intake.stappen,geschikt:'2026-01-01'}};
  const result=projecteerDossiers([geschikt],[],[d])[0];assert.equal(result.stappen.aangemeld,'2026-01-02');assert(!result.stappen.ingediend);
  assert(projecteerDossiers([geschikt],[],[{...d,status:'ingebrekestelling-verstuurd'}])[0].stappen.ingediend);
  assert(!projecteerDossiers([geschikt],[],[{...d,status:'afgewezen'}])[0].stappen.ingediend);
});
test('intake preview routes to staff without legal conclusion',()=>{
  assert.equal(intakeVolgende('start','wia-aanvraag'),'brief');
  assert.equal(intakeVolgende('brief','ja'),'upload');
  assert.equal(intakeVolgende('brief','nee'),'geenbrief');
  assert.equal(intakeVolgende('start','anders'),'overdracht');
  assert.deepEqual(INTAKE_VRAGEN.overdracht.keuzes,[]);
  assert.throws(()=>intakeVolgende('start','ongeautoriseerd'));
});

test('human-guided dialogue stores choice, not chat or false delivery milestones',async()=>{
  const db=new GeheugenOpslag();
  await db.zetRij(LEADS,'a',{id:'a',procedure:'onbekend',stappen:{gesprek:'2026-01-01'}});
  await registreerIntakeKeuze(db,'a','wia-aanvraag');
  await registreerIntakeKeuze(db,'a','ja');
  await registreerIntakeKeuze(db,'a','medewerker');
  const r=await db.rij(LEADS,'a');
  assert.equal(r.procedure,'wia-aanvraag');assert.equal(r.overdracht,true);
  assert(!r.stappen['brief-gevraagd']);assert(!r.stappen.geschikt);
});
