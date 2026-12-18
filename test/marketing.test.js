import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { GeheugenOpslag } from '../src/opslag.js';
import { nieuweIntake, werkIntakeBij, zetDagkosten, vatSamen, LEADS, KOSTEN, dagVan, geldigeHandtekening, leesWhatsAppBronnen } from '../src/marketing.js';
test('intake, menselijke stappen en sluitreden blijven apart',async()=>{
  const db=new GeheugenOpslag(), r=await nieuweIntake(db,{bron:'meta',adId:'123'});
  await assert.rejects(werkIntakeBij(db,r.id,{actie:'stap',stap:'geschikt'}),/voorgaande/);
  await werkIntakeBij(db,r.id,{actie:'stap',stap:'brief-ontvangen'});
  await werkIntakeBij(db,r.id,{actie:'stap',stap:'geschikt'});
  await werkIntakeBij(db,r.id,{actie:'sluit',reden:'klant-wil-niet'});
  await assert.rejects(werkIntakeBij(db,r.id,{actie:'stap',stap:'ingediend'}),/Heropen/);
  const x=vatSamen(await db.rijen(LEADS),[],dagVan(),dagVan()).groepen[0];
  assert.equal(x.geschikt,1);assert.equal(x.ingediend,0);assert.equal(x.redenen['klant-wil-niet'],1);assert.equal(x.centen,null);
});
test('dagkosten upsert en aparte advertentie-ID, nul is niet ontbrekend',async()=>{
  const db=new GeheugenOpslag();
  for(const centen of [100,200])await zetDagkosten(db,{bron:'meta',adId:'123',dag:dagVan(),centen});
  await zetDagkosten(db,{bron:'meta',adId:'456',dag:dagVan(),centen:0});
  const rows=vatSamen([],await db.rijen(KOSTEN),dagVan(),dagVan()).groepen;
  assert.equal(rows.length,2);assert.equal(rows[0].centen,200);assert.equal(rows[1].centen,0);
  await assert.rejects(zetDagkosten(db,{bron:'meta',adId:'abc@ex.nl',dag:dagVan(),centen:100}));
});
test('WhatsApp-bronextractie bewaart uitsluitend pseudoniem en bron, controleert handtekening',()=>{
  const secret='test-geheim', body=JSON.stringify({object:'whatsapp_business_account',entry:[{changes:[{field:'messages',value:{metadata:{phone_number_id:'123'},messages:[{from:'31600000000',id:'m1',text:{body:'fictieve medische tekst'},referral:{source_type:'ad',source_id:'456'}}]}}]}]});
  const sig='sha256='+createHmac('sha256',secret).update(body).digest('hex');
  assert(geldigeHandtekening(body,sig,secret));assert(!geldigeHandtekening(body+'x',sig,secret));
  const result=leesWhatsAppBronnen(JSON.parse(body),{telefoonId:'123',sleutel:secret});
  assert.equal(result[0].adId,'456');assert.deepEqual(Object.keys(result[0]),['id','bron','adId']);assert(!JSON.stringify(result).includes('31600000000'));
  assert.deepEqual(leesWhatsAppBronnen(JSON.parse(body),{telefoonId:'ander',sleutel:secret}),[]);
});
test('bron staat bij eerste registratie vast en herhaalde registratie telt niet dubbel',async()=>{
  const db=new GeheugenOpslag();await nieuweIntake(db,{bron:'meta',adId:'1'},{id:'test'});
  await nieuweIntake(db,{bron:'google',adId:'2'},{id:'test'});
  assert.equal((await db.rijen(LEADS)).length,1);assert.equal((await db.rij(LEADS,'test')).bron,'meta');
});
