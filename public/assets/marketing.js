const $ = id => document.getElementById(id);
const fmt = new Intl.DateTimeFormat('sv-SE', { timeZone:'Europe/Amsterdam' });
const euro = n => n == null ? '—' : new Intl.NumberFormat('nl-NL',{style:'currency',currency:'EUR'}).format(n/100);
const procedures = ['onbekend','wia-aanvraag','wia-herbeoordeling','medisch-bezwaar','ziektewet','overig'];
const redenen = ['geen-reactie','algemene-vraag','geen-brief','termijn-niet-verstreken','andere-procedure','juridisch-ongeschikt','klant-wil-niet','overig'];
const kanalen = ['onbekend','meta','google','organisch','direct'];
const stappen = ['gesprek','brief-gevraagd','brief-ontvangen','geschikt','aangemeld','ingediend'];
const el = (tag, txt) => {const e=document.createElement(tag); if(txt!==undefined)e.textContent=txt; return e;};
function opties(select, values){select.replaceChildren(...values.map(v=>{const o=el('option',v);o.value=v;return o;}));}
const adNamen = {'120256591479810191':'C1 – Beslisdatum','120256591479930191':'C2 – Bewustwording','120256591480100191':'C4 – Eigen regie'};
const adLabel = r => r.bron+' / '+(r.adId ? (r.bron==='meta' && adNamen[r.adId] ? adNamen[r.adId]+' ('+r.adId+')' : r.adId) : 'onbekend');
function tabel(koppen, rijen, klasse, leeg){
  if(!rijen.length){const p=el('p',leeg);p.className='lege-staat';return p;}
  const t=el('table'), h=el('thead'), r=el('tr'); t.className=klasse;t.setAttribute('role','table');
  r.append(...koppen.map(x=>{const th=el('th',x);th.scope='col';return th;}));h.append(r);t.append(h);
  const b=el('tbody');for(const rij of rijen){const tr=el('tr');for(const [i,cel] of rij.entries()){const td=el('td');td.dataset.label=koppen[i];td.append(cel instanceof Node?cel:document.createTextNode(String(cel??'—')));tr.append(td);}b.append(tr);}t.append(b);return t;
}
const vandaag=fmt.format(new Date());
$('filters').elements.tot.value=vandaag;
$('filters').elements.vanaf.value=fmt.format(new Date(Date.now()-29*86400000));
$('lead').elements.dag.value=vandaag;$('kosten').elements.dag.value=vandaag;
opties($('lead').elements.bron,kanalen);opties($('lead').elements.procedure,procedures);
let bezig=false;
async function api(path='',method='GET',body){
  const res=await fetch('/api/beheer/marketing'+path,{method,headers:body?{'Content-Type':'application/json'}:{},body:body?JSON.stringify(body):undefined,cache:'no-store'});
  if(!res.ok){if(res.status===401){$('inhoud').hidden=true;$('login-link').hidden=false;}let msg;try{msg=(await res.json()).fout;}catch{}throw Error(msg||'Verzoek mislukt ('+res.status+').');}return res.json();
}
function knop(tekst,actie){const b=el('button',tekst);b.type='button';b.onclick=()=>mutatie(actie);return b;}
async function mutatie(actie){if(bezig)return;bezig=true;$('error').textContent='';$('bericht').textContent='Bezig…';try{await actie();await laden();}catch(e){$('error').textContent=e.message;}finally{bezig=false;if($('bericht').textContent==='Bezig…')$('bericht').textContent='Gereed.';}}
function acties(r,protocol,briefcheckGereed){
  const box=el('div');box.className='acties';
  const wijzig=(actie,extra={})=>api('/intakes','PATCH',{id:r.id,actie,...extra});
  const p=el('select');p.setAttribute('aria-label','Procedure');opties(p,procedures);p.value=r.procedure;
  p.onchange=()=>mutatie(()=>wijzig('procedure',{procedure:p.value}));box.append(p);
  if(r.gesloten){box.append(knop('Heropen',()=>wijzig('heropen')));return box;}
  const vraag=protocol?.[r.intakeStaat||'start'];
  if(vraag){
    const veld=el('details');const summary=el('summary',r.overdracht?'Overdracht aan medewerker':'Intakeprotocol');
    veld.append(summary,el('p',vraag.tekst));
    for(const keuze of vraag.keuzes)veld.append(knop(keuze,()=>api('/intake-actie','POST',{id:r.id,keuze})));
    box.append(veld);
  }
  if(briefcheckGereed){
    if(r.briefcheck?.beschikbaar){
      const a=el('a','Download ontvangen brief');a.href='/api/beheer/marketing/briefcheck?id='+encodeURIComponent(r.id);a.download='';box.append(a);
      box.append(knop('Verwijder tijdelijke brief',()=>api('/briefcheck','DELETE',{id:r.id})));
    }else if(!r.stappen.geschikt){
      box.append(knop('Maak briefchecklink',async()=>{
        const link=await api('/briefcheck','POST',{id:r.id});
        window.prompt('Kopieer deze tijdelijke link naar WhatsApp:',link.url);
      }),knop('Trek briefchecklink in',()=>api('/briefcheck','DELETE',{id:r.id})));
    }
  }
  const toegestaan=stappen.filter(s=>!r.stappen[s]&&({'brief-gevraagd':true,'brief-ontvangen':true,geschikt:r.stappen['brief-ontvangen'],aangemeld:r.stappen.geschikt,ingediend:r.stappen.aangemeld}[s]));
  for(const s of toegestaan)box.append(knop(s,()=>wijzig('stap',{stap:s})));
  if(r.stappen.geschikt&&!r.linkId)box.append(knop('Maak aanmeldlink',async()=>{
    const link=await api('/link','POST',{id:r.id});
    // De link wordt niet opnieuw opgehaald of opgeslagen in de marketingmodule.
    window.prompt('Kopieer deze eenmalig getoonde aanmeldlink:',link.url);
  }));
  const reden=el('select');reden.setAttribute('aria-label','Reden afsluiten');opties(reden,redenen);
  box.append(reden,knop('Afsluiten',()=>wijzig('sluit',{reden:reden.value})));return box;
}
async function laden(){
  const q=new URLSearchParams(new FormData($('filters')));
  const d=await api('?'+q);$('login-link').hidden=true;$('inhoud').hidden=false;$('invoer').hidden=!d.magWijzigen;
  $('integraties').textContent=(d.metaGereed?'Meta API geconfigureerd':'Meta API nog niet geconfigureerd')+' · '+(d.whatsappGereed?'WhatsApp webhook geconfigureerd (nog geen verzendfunctie)':'WhatsApp webhook uitgeschakeld')+(d.telnyxTestGereed?' · Telnyx testconfiguratie aanwezig':' · Telnyx test uitgeschakeld')+(d.briefcheckGereed?' · Briefcheck geconfigureerd':' · Briefcheck uitgeschakeld')+(d.laatsteImport?' · Laatste import: '+d.laatsteImport.op+' ('+d.laatsteImport.rijen+' rijen)':'');
  $('meta-import').hidden=!(d.metaGereed&&d.magImporteren);
  const g=d.groepen, som=k=>g.reduce((a,r)=>a+(r[k]||0),0);
  const betaald=g.filter(r=>['meta','google'].includes(r.bron));
  const onbekend=betaald.some(r=>r.centen==null);
  const kost=betaald.length&&!onbekend?som('centen'):null;
  const kaart=(label,waarde)=>{let b=el('div');b.className='panel';let v=el('div',waarde);v.className='metric';let l=el('div',label);l.className='metric-label';b.append(v,l);return b;};
  $('metrics').replaceChildren(...[['Ingevoerde kosten',euro(kost)],['Gesprekken',som('gesprekken')],['Brieven',som('brieven')],['Geschikt',som('geschikt')],['Ingediend',som('ingediend')]].map(x=>kaart(...x)));
  $('ads').replaceChildren(tabel(['Kanaal / ad-ID','Kosten','Gesprekken','Brieven','Geschikt','Aangemeld','Ingediend','€/brief*','€/geschikt*','€/zaak*','Afsluitredenen'],g.map(r=>[
    adLabel(r),euro(r.centen),r.gesprekken,r.brieven,r.geschikt,r.aangemeld,r.ingediend,
    ...['brieven','geschikt','ingediend'].map(k=>euro(r.centen!=null&&r[k]?r.centen/r[k]:null)),
    Object.entries(r.redenen).map(([k,v])=>k+': '+v).join(', ')
  ]),'ads-table','Nog geen advertentiegegevens in deze periode.'));
  $('leads').replaceChildren(tabel(['Intake-ID','Datum','Bron / ad-ID','Procedure','Stappen','Afsluiting','Aanmeldlink','Dossier','Acties'],d.intakes.map(r=>[
    r.id,r.dag,adLabel(r),r.procedure,stappen.filter(s=>r.stappen[s]).join(' · '),r.gesloten?.reden||'open',r.linkId?(r.stappen.aangemeld?'Gebruikt':'Aangemaakt'):'—', (r.dossierReferentie||'—')+(r.dossierStatus?' · '+r.dossierStatus:''), d.magWijzigen?acties(r,d.protocol,d.briefcheckGereed):'—'
  ]),'leads-table','Nog geen intakes in deze periode.'));
}
$('filters').onsubmit=e=>{e.preventDefault();mutatie(()=>{});};
$('lead').onsubmit=e=>{e.preventDefault();const body=Object.fromEntries(new FormData(e.target));mutatie(()=>api('/intakes','POST',body));};
$('kosten').onsubmit=e=>{e.preventDefault();const {euro,...body}=Object.fromEntries(new FormData(e.target));mutatie(()=>api('/kosten','PUT',{...body,centen:Math.round(Number(euro)*100)}));};
$('meta-import').onclick=()=>mutatie(async()=>{
  const periode=Object.fromEntries(new FormData($('filters')));
  const result=await api('/meta-import','POST',periode);
  $('bericht').textContent=result.rijen+' advertentiedagen geïmporteerd. Controleer volledigheid met Ads Manager.';
});
async function preview(body={}){
  const r=await api('/intake-preview','POST',body);
  const p=$('preview');p.replaceChildren(el('p',r.tekst));
  for(const keuze of r.keuzes)p.append(knop(keuze,()=>preview({staat:r.staat,keuze})));
}
$('preview-start').onclick=()=>mutatie(()=>preview());
laden().catch(e=>{$('error').textContent=e.message;});


let agentStaat='nieuw';
$('agent-form').onsubmit=async e=>{
  e.preventDefault();
  const veld=e.target.elements.invoer;
  const knop=e.target.querySelector('button');
  knop.disabled=true;
  try {
    const r=await api('/agent-preview','POST',{staat:agentStaat,invoer:veld.value});
    agentStaat=r.staat; $('agent-reply').textContent=r.tekst||'Geen automatisch antwoord.';
    veld.value='';
  } catch(err){$('agent-reply').textContent=err.message;}
  finally{knop.disabled=false;}
};
$('agent-reset').onclick=()=>{agentStaat='nieuw';$('agent-reply').textContent='';$('agent-form').reset();};
