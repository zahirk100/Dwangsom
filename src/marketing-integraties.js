// Read-only Meta cost import, signed webhook intake, and dossier projection.
// No chat contents, phone numbers, access tokens or legal decisions are retained.
import { timingSafeEqual } from 'node:crypto';
import { LEADS, dagVan, nieuweIntake, zetDagkosten, leesWhatsAppBronnen, geldigeHandtekening } from './marketing.js';

export const IMPORTS = 'marketing_imports';
const error = (msg,statuscode=400) => Object.assign(new Error(msg),{statuscode});
const geldigId = x => typeof x === 'string' && /^\d{1,32}$/.test(x);
function validDag(x) {
  if(typeof x!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(x)) return false;
  const d=new Date(x+'T00:00:00Z');
  return Number.isFinite(+d)&&d.toISOString().slice(0,10)===x;
}
export function metaConfig(env=process.env) {
  const account=env.MARKETING_META_ACCOUNT_ID?.replace(/^act_/,'');
  const versie=env.MARKETING_META_GRAPH_VERSION;
  const campagnes=(env.MARKETING_META_CAMPAIGNS||'').split(',').map(s=>s.trim()).filter(Boolean);
  if(!geldigId(account)||!/^v\d{1,3}\.0$/.test(versie||'')||!campagnes.length||!campagnes.every(geldigId)||!env.MARKETING_META_ADS_TOKEN)
    return null;
  return {account,versie,campagnes:[...new Set(campagnes)],token:env.MARKETING_META_ADS_TOKEN};
}
/** All pages validated before writing. Page URL supplied by Meta is never followed;
 * only the cursor is reused on the fixed graph.facebook.com origin. */
export async function haalMetaDagkosten(config,{vanaf,tot},fetchFn=fetch) {
  if(!config||!geldigId(config.account)||!/^v\d{1,3}\.0$/.test(config.versie)||!config.campagnes?.length||!config.campagnes.every(geldigId)||!config.token) throw error('Meta-import is nog niet geconfigureerd.',503);
  if(!validDag(vanaf)||!validDag(tot)||vanaf>tot||tot>=dagVan()||(Date.parse(tot)-Date.parse(vanaf))/86400000>30) throw error('Kies maximaal 31 volledige dagen, tot en met gisteren.');
  const url=new URL('https://graph.facebook.com/'+config.versie+'/act_'+config.account+'/insights');
  url.search=new URLSearchParams({
    level:'ad',time_increment:'1',fields:'account_id,account_currency,campaign_id,ad_id,date_start,date_stop,spend,impressions',
    time_range:JSON.stringify({since:vanaf,until:tot}),
    filtering:JSON.stringify([{field:'campaign.id',operator:'IN',value:config.campagnes}]),limit:'200'
  });
  const result=new Map(), cursors=new Set();
  for(let page=0;page<20;page++){
    let resp;
    try{resp=await fetchFn(url.toString(),{headers:{Authorization:'Bearer '+config.token},redirect:'error',signal:AbortSignal.timeout(10000)});}catch{throw error('Meta API is niet bereikbaar.',502);}
    if(!resp.ok)throw error('Meta API heeft de import geweigerd. Controleer account, token en ads_read.',502);
    let json;try{json=await resp.json();}catch{throw error('Meta gaf geen geldige gegevens terug.',502);}
    if(!Array.isArray(json.data)||json.error)throw error('Meta gaf geen geldige gegevens terug.',502);
    for(const r of json.data){
      if(r.account_id!==config.account||r.account_currency!=='EUR'||!config.campagnes.includes(r.campaign_id)||!geldigId(r.ad_id)||!validDag(r.date_start)||r.date_start!==r.date_stop||r.date_start<vanaf||r.date_start>tot||typeof r.spend!=='string'||!/^\d+(\.\d{1,6})?$/.test(r.spend))throw error('Onverwachte valuta, campagne of rij; import afgebroken.',502);
      const centen=Math.round(Number(r.spend)*100);
      if(!Number.isSafeInteger(centen)||centen>100000000)throw error('Ongeldige advertentiekosten.',502);
      const id=r.ad_id+':'+r.date_start;
      if(result.has(id))throw error('Dubbele advertentiedag in Meta-respons; import afgebroken.',502);
      result.set(id,{bron:'meta',adId:r.ad_id,dag:r.date_start,centen});
    }
    if(!json.paging?.next)return [...result.values()];
    const after=json.paging?.cursors?.after;
    if(typeof after!=='string'||!after||after.length>2000||cursors.has(after))throw error('Meta paginering ongeldig.',502);
    cursors.add(after);url.searchParams.set('after',after);
  }
  throw error('Te veel resultaten; kies een kortere periode.',502);
}
export async function importeerMeta(opslag,config,periode,fetchFn=fetch){
  const rijen=await haalMetaDagkosten(config,periode,fetchFn);
  const moment=new Date().toISOString();
  // Do not infer zero when Meta omits a row; keep the prior record until a complete
  // account-level reconciliation. Sequential writes are repeatable after failure.
  for(const rij of rijen)await zetDagkosten(opslag,rij);
  const verslag={id:'meta',op:moment,vanaf:periode.vanaf,tot:periode.tot,rijen:rijen.length,scope:config.campagnes.length};
  await opslag.zetRij(IMPORTS,'meta',verslag);
  return verslag;
}

/** Signed webhook for direct Meta JSON only. No sending or raw storage. */
export function whatsappConfig(env=process.env){
  if(env.MARKETING_WHATSAPP_WEBHOOK!=='1'||!geldigId(env.WHATSAPP_PHONE_ID)||!env.WHATSAPP_APP_SECRET||!env.WHATSAPP_VERIFY_TOKEN||!env.WHATSAPP_PSEUDONYM_KEY||env.WHATSAPP_PSEUDONYM_KEY.length<32)return null;
  return {telefoonId:env.WHATSAPP_PHONE_ID,geheim:env.WHATSAPP_APP_SECRET,verify:env.WHATSAPP_VERIFY_TOKEN,sleutel:env.WHATSAPP_PSEUDONYM_KEY};
}
export function verifieerChallenge(query,config){
  const token=query.get('hub.verify_token')||'';
  const expected=config?.verify||'';
  const a=Buffer.from(token),b=Buffer.from(expected);
  const challenge=query.get('hub.challenge')||'';
  return expected&&a.length===b.length&&timingSafeEqual(a,b)&&query.get('hub.mode')==='subscribe'&&/^\d{1,30}$/.test(challenge)?challenge:null;
}
export async function ontvangWhatsApp(opslag,raw,signature,config){
  if(!config||!geldigeHandtekening(raw,signature,config.geheim))throw error('Onbevoegd.',403);
  let payload;try{payload=JSON.parse(raw.toString('utf8'));}catch{throw error('Ongeldige payload.');}
  const bronnen=leesWhatsAppBronnen(payload,config);
  // First-contact ID is a keyed pseudonym; a second conversation/case requires
  // manual creation until a contact-to-many-cases data model is approved.
  for(const bron of bronnen)await nieuweIntake(opslag,bron,{id:bron.id});
  return {ontvangen:bronnen.length};
}

/** Only explicit, documented portfolio events. Never infer legal eligibility or
 * a submitted case from a sign-up alone. Existing state stays authoritative. */
export function projecteerDossiers(intakes,links,dossiers){
  const perLink=new Map(links.map(l=>[l.id,l]));
  const perRef=new Map(dossiers.map(d=>[d.referentie,d]));
  const perIntake=new Map(dossiers.filter(d=>typeof d.meta?.marketingIntakeId==='string').map(d=>[d.meta.marketingIntakeId,d]));
  const verzonden=new Set(['ingebrekestelling-verstuurd','dwangsom-geclaimd']);
  return intakes.map(r=>{
    const link=perLink.get(r.linkId);
    const d=perIntake.get(r.id)||perRef.get(link?.referentie);
    if(!d)return r;
    const stappen={...r.stappen};
    if(r.stappen.geschikt) {
      stappen.aangemeld??=link?.gebruiktOp||d.aangemaaktOp;
      const historie=(d.historie||[]).find(h=>typeof h.tekst==='string' && /naar "(Ingebrekestelling verstuurd|Dwangsom geclaimd)"\.$/.test(h.tekst));
      if(historie?.op||verzonden.has(d.status))stappen.ingediend??=historie?.op||d.gewijzigdOp||d.aangemaaktOp;
    }
    return {...r,stappen,dossierStatus:d.status,dossierReferentie:d.referentie};
  });
}

/** Provider-agnostic intake dialogue in Dutch. Only explicit selections; no
 * free text, no legal advice. In preview this does not change data/send messages. */
export const INTAKE_VRAGEN = {
  start:{tekst:'Hallo! Ik ben de digitale assistent van NuBeslist. Wij kunnen gratis kijken of UWV te laat is met een beslissing. Waar wacht je op?',keuzes:['wia-aanvraag','wia-herbeoordeling','medisch-bezwaar','ziektewet','anders','medewerker']},
  brief:{tekst:'Heb je een brief van UWV waarin staat wanneer je een beslissing zou krijgen?',keuzes:['ja','nee','weet-niet','medewerker']},
  upload:{tekst:'Bedankt. Deel de brief via de beveiligde uploadlink die een medewerker je stuurt. Stuur geen BSN of medische gegevens in de chat.',keuzes:['medewerker']},
  geenbrief:{tekst:'Geen probleem. Een medewerker kan samen met je kijken welke brief of datum nodig is.',keuzes:['medewerker']},
  overdracht:{tekst:'Ik zet je vraag door naar een medewerker. Die beoordeelt of we je kunnen helpen. Je zit nergens aan vast.',keuzes:[]}
};
export function intakeVolgende(staat='start',keuze){
  const q=INTAKE_VRAGEN[staat];
  if(!q||!q.keuzes.includes(keuze))throw error('Kies een geldige optie.');
  if(keuze==='medewerker'||keuze==='anders')return 'overdracht';
  if(staat==='start')return 'brief';
  if(staat==='brief')return keuze==='ja'?'upload':'geenbrief';
  return 'overdracht';
}

/** Human-guided protocol: a structured selection is registered without chat
 * content. Suggested question is not an event sent to the client. */
export async function registreerIntakeKeuze(opslag,id,keuze){
  const r=await opslag.rij(LEADS,id);
  if(!r)throw error('Intake niet gevonden.',404);
  if(r.gesloten)throw error('Heropen de intake eerst.',409);
  const vorig=r.intakeStaat||'start';
  const staat=intakeVolgende(vorig,keuze);
  const next={...r,intakeStaat:staat,intakeBijgewerktOp:new Date().toISOString()};
  if(vorig==='start'&&['wia-aanvraag','wia-herbeoordeling','medisch-bezwaar','ziektewet'].includes(keuze))next.procedure=keuze;
  if(staat==='overdracht')next.overdracht=true;
  await opslag.zetRij(LEADS,id,next);
  return {staat,...INTAKE_VRAGEN[staat]};
}
