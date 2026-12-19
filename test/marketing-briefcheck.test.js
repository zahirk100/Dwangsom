import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes,randomUUID } from 'node:crypto';
import { briefConfig,maakBriefLink,controleerBriefLink,ontvangBrief,haalBrief,verwijderBrief,voegOntvangstToe,RECEIPTS } from '../src/marketing-briefcheck.js';
const pdf=Buffer.from('%PDF-1.4\nfictief testbestand\n%%EOF');
const id=randomUUID();
function fake(){
  let temp=null;const records=new Map([['marketing_intakes:'+id,{id,stappen:{gesprek:'2026-12-19'}}]]);
  return {soort:'redis',records,rij:async(c,i)=>records.get(c+':'+i),
    marketingTemp:async()=>temp,
    marketingCAS:async(_s,i,expected,next,ttl,receipt)=>{
      assert.equal(ttl,604800);assert.equal(i,id);
      if((temp?.rev||null)!==expected)return false;
      temp=next;if(receipt)records.set(RECEIPTS+':'+i,receipt);return true;
    }};
}
const key=randomBytes(32).toString('hex');
test('briefcheck: random one-use link, encryption, verified receipt, staff download, delete',async()=>{
  const db=fake(),config=briefConfig(db,{MARKETING_BRIEFCHECK:'1',MARKETING_BRIEFCHECK_KEY:key});
  assert.equal(briefConfig(db,{}),null);
  const a=await maakBriefLink(db,id);
  const b=await maakBriefLink(db,id); // earlier token invalidated atomically
  await assert.rejects(controleerBriefLink(db,a.token),{statuscode:404});
  assert.equal((await controleerBriefLink(db,b.token)).geldig,true);
  await assert.rejects(ontvangBrief(db,config,{token:b.token,data:Buffer.from('<html>').toString('base64')}),{statuscode:400});
  const result=await Promise.allSettled([1,2].map(()=>ontvangBrief(db,config,{token:b.token,data:pdf.toString('base64')})));
  assert.equal(result.filter(x=>x.status==='fulfilled').length,1);
  assert.equal(result.filter(x=>x.status==='rejected').length,1);
  const record=await db.marketingTemp();assert.equal(record.hash,undefined);
  assert.ok(!JSON.stringify(record).includes(pdf.toString('base64')));
  assert.deepEqual((await haalBrief(db,config,id)).buffer,pdf);
  await assert.rejects(haalBrief(db,{key:randomBytes(32)},id));
  const lead=db.records.get('marketing_intakes:'+id);
  const o=db.records.get(RECEIPTS+':'+id);
  assert.ok(voegOntvangstToe([lead],[o])[0].stappen['brief-ontvangen']);
  assert.equal(voegOntvangstToe([lead],[o])[0].stappen.geschikt,undefined);
  await verwijderBrief(db,id);
  await assert.rejects(haalBrief(db,config,id),{statuscode:404});
  assert.ok(db.records.get(RECEIPTS+':'+id).verwijderdOp);
});
test('closed intake cannot receive; feature rejects non Redis and invalid key',async()=>{
  const db=fake();const link=await maakBriefLink(db,id);
  db.records.get('marketing_intakes:'+id).gesloten={reden:'overig'};
  await assert.rejects(controleerBriefLink(db,link.token),{statuscode:404});
  assert.equal(briefConfig({...db,soort:'bestand'},{MARKETING_BRIEFCHECK:'1',MARKETING_BRIEFCHECK_KEY:key}),null);
});
