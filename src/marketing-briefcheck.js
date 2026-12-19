// One-use, short-lived bearer link. No name, BSN, OCR or third-party upload.
// A document is kept encrypted in a private Redis TTL key. Receipt metadata is
// independent, so expiry does not erase the historical funnel milestone.
import { randomBytes, randomUUID, createHash, createCipheriv, createDecipheriv, timingSafeEqual } from 'node:crypto';
import { LEADS } from './marketing.js';

export const RECEIPTS='marketing_brief_receipts';
const SOORT='briefcheck';
const TTL=7*24*60*60;
const MAX=1800000; // fits typical Redis/hosting request limits incl. base64
const fout=(s,statuscode=400)=>Object.assign(new Error(s),{statuscode});
const idOk=s=>typeof s==='string'&&/^[a-f0-9-]{36,64}$/.test(s);
const hash=s=>createHash('sha256').update(s).digest('hex');
const rev=()=>randomUUID();
export function briefConfig(opslag,env=process.env){
  if(env.MARKETING_BRIEFCHECK!=='1'||opslag.soort!=='redis'||!opslag.marketingCAS||!opslag.marketingTemp)return null;
  const raw=env.MARKETING_BRIEFCHECK_KEY||'';
  if(!/^[a-fA-F0-9]{64}$/.test(raw))return null;
  return {key:Buffer.from(raw,'hex')};
}
function parseToken(token){
  if(typeof token!=='string'||token.length>110)throw fout('Deze link is niet geldig.',404);
  const [id,secret,...rest]=token.split('.');
  if(!idOk(id)||! /^[A-Za-z0-9_-]{43}$/.test(secret||'')||rest.length)throw fout('Deze link is niet geldig.',404);
  return {id,secret};
}
async function geldig(opslag,token){
  const {id,secret}=parseToken(token);
  const r=await opslag.marketingTemp(SOORT,id);
  if(!r||r.staat!=='open'||r.expires<=Date.now()||!timingSafeEqual(Buffer.from(r.hash,'hex'),Buffer.from(hash(secret),'hex')))throw fout('Deze link is verlopen, ingetrokken of al gebruikt.',404);
  const lead=await opslag.rij(LEADS,id);
  if(!lead||lead.gesloten)throw fout('Deze link is niet meer geldig.',404);
  return {id,r};
}
export async function maakBriefLink(opslag,id){
  if(!idOk(id))throw fout('Onbekende intake.',404);
  const lead=await opslag.rij(LEADS,id);
  if(!lead||lead.gesloten||lead.stappen.geschikt)throw fout('Alleen een open, nog niet goedgekeurde intake kan een briefcheck krijgen.',409);
  const old=await opslag.marketingTemp(SOORT,id);
  if(old?.staat==='ontvangen')throw fout('Er is al een brief. Verwijder deze eerst indien vervanging nodig is.',409);
  const secret=randomBytes(32).toString('base64url');
  const expires=Date.now()+TTL*1000;
  if(!await opslag.marketingCAS(SOORT,id,old?.rev||null,{rev:rev(),staat:'open',hash:hash(secret),expires},TTL))throw fout('Intake is zojuist gewijzigd. Probeer opnieuw.',409);
  return {token:id+'.'+secret,verlooptOp:new Date(expires).toISOString()};
}
export async function controleerBriefLink(opslag,token){await geldig(opslag,token);return {geldig:true,maxBytes:MAX};}
function valideer(data){
  if(typeof data!=='string'||data.length>Math.ceil(MAX/3)*4||data.length%4!==0||!/^[A-Za-z0-9+/]+={0,2}$/.test(data))throw fout('Gebruik een PDF, JPG of PNG van maximaal 1,8 MB.');
  const b=Buffer.from(data,'base64');
  if(!b.length||b.length>MAX||b.toString('base64')!==data)throw fout('Ongeldig bestand.');
  let ext,mediaType;
  if(b.subarray(0,5).toString()==='%PDF-'&&b.subarray(-1024).includes(Buffer.from('%%EOF'))){ext='pdf';mediaType='application/pdf';}
  else if(b[0]===255&&b[1]===216&&b[2]===255&&b.at(-2)===255&&b.at(-1)===217){ext='jpg';mediaType='image/jpeg';}
  else if(b.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'))&&b.subarray(-12,-8).equals(Buffer.alloc(4))&&b.subarray(-8,-4).toString()==='IEND'){ext='png';mediaType='image/png';}
  else throw fout('Dit bestand lijkt geen geldige PDF, JPG of PNG.');
  return {b,ext,mediaType};
}
export async function ontvangBrief(opslag,config,{token,data}){
  const {id,r}=await geldig(opslag,token);
  const {b,ext,mediaType}=valideer(data);
  const iv=randomBytes(12);
  const cipher=createCipheriv('aes-256-gcm',config.key,iv);
  cipher.setAAD(Buffer.from('nubeslist-brief:'+id));
  const enc=Buffer.concat([cipher.update(b),cipher.final()]);
  const nu=new Date(), expires=Date.now()+TTL*1000;
  const eerder=await opslag.rij(RECEIPTS,id);
  const ontvangst={id,ontvangenOp:eerder?.ontvangenOp||nu.toISOString(),beschikbaarTot:new Date(expires).toISOString(),verwijderdOp:null};
  const bestand={rev:rev(),staat:'ontvangen',expires,ext,mediaType,iv:iv.toString('base64'),tag:cipher.getAuthTag().toString('base64'),data:enc.toString('base64')};
  if(!await opslag.marketingCAS(SOORT,id,r.rev,bestand,TTL,ontvangst))throw fout('Deze link is al gebruikt of gewijzigd.',409);
  return {ontvangen:true};
}
export async function haalBrief(opslag,config,id){
  if(!idOk(id))throw fout('Onbekende intake.',404);
  const r=await opslag.marketingTemp(SOORT,id);
  if(!r||r.staat!=='ontvangen'||r.expires<=Date.now())throw fout('Geen tijdelijke brief beschikbaar.',404);
  const dec=createDecipheriv('aes-256-gcm',config.key,Buffer.from(r.iv,'base64'));
  dec.setAAD(Buffer.from('nubeslist-brief:'+id));dec.setAuthTag(Buffer.from(r.tag,'base64'));
  return {buffer:Buffer.concat([dec.update(Buffer.from(r.data,'base64')),dec.final()]),ext:r.ext,mediaType:r.mediaType};
}
export async function verwijderBrief(opslag,id){
  if(!idOk(id))throw fout('Onbekende intake.',404);
  const r=await opslag.marketingTemp(SOORT,id);
  if(!r)return {verwijderd:false};
  const o=await opslag.rij(RECEIPTS,id);
  if(!await opslag.marketingCAS(SOORT,id,r.rev,null,TTL,o?{...o,verwijderdOp:new Date().toISOString()}:null))throw fout('Intake gewijzigd. Probeer opnieuw.',409);
  return {verwijderd:true};
}
export function voegOntvangstToe(leads,receipts){
  const map=new Map(receipts.map(r=>[r.id,r]));
  return leads.map(r=>{
    const o=map.get(r.id);
    return o?{...r,stappen:{...r.stappen,'brief-ontvangen':r.stappen['brief-ontvangen']||o.ontvangenOp},briefcheck:{ontvangenOp:o.ontvangenOp,beschikbaar:!o.verwijderdOp&&Date.parse(o.beschikbaarTot)>Date.now(),beschikbaarTot:o.beschikbaarTot}}:r;
  });
}
