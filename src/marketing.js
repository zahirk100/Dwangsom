// Interne marketingregistratie. Geen namen, telefoonnummers, chatteksten of documenten.
import { randomUUID, createHmac, timingSafeEqual } from 'node:crypto';

export const LEADS = 'marketing_intakes';
export const KOSTEN = 'marketing_dagkosten';
export const KANALEN = ['meta', 'google', 'organisch', 'direct', 'onbekend'];
export const PROCEDURES = ['onbekend', 'wia-aanvraag', 'wia-herbeoordeling', 'medisch-bezwaar', 'ziektewet', 'overig'];
export const STAPPEN = ['gesprek', 'brief-gevraagd', 'brief-ontvangen', 'geschikt', 'aangemeld', 'ingediend'];
export const REDENEN = ['geen-reactie', 'algemene-vraag', 'geen-brief', 'termijn-niet-verstreken', 'andere-procedure', 'juridisch-ongeschikt', 'klant-wil-niet', 'overig'];
const dagFmt = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Amsterdam' });
export const dagVan = (d = new Date()) => dagFmt.format(d);
const fout = (bericht, statuscode = 400) => Object.assign(new Error(bericht), { statuscode });
function keuze(waarde, geldig) {
  if (!geldig.includes(waarde)) throw fout('Ongeldige keuze.');
  return waarde;
}
function datum(waarde) {
  if (typeof waarde !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(waarde)) throw fout('Ongeldige datum.');
  const d = new Date(waarde + 'T12:00:00Z');
  if (!Number.isFinite(+d) || d.toISOString().slice(0, 10) !== waarde || waarde > dagVan()) throw fout('Ongeldige datum.');
  return waarde;
}
function advertentie(waarde) {
  if (waarde == null || waarde === '') return '';
  // Alleen numerieke platform-ID's; geen zoektermen of vrije tekst.
  if (typeof waarde !== 'string' || !/^\d{1,32}$/.test(waarde)) throw fout('Gebruik het numerieke advertentie-ID.');
  return waarde;
}
export async function nieuweIntake(opslag, invoer = {}, { id = randomUUID(), nu = new Date() } = {}) {
  const bron = keuze(invoer.bron ?? 'onbekend', KANALEN);
  const adId = advertentie(invoer.adId);
  if (adId && !['meta', 'google'].includes(bron)) throw fout('Advertentie-ID vereist een advertentiekanaal.');
  const bestaand = await opslag.rij(LEADS, id);
  if (bestaand) return bestaand;
  const rij = {
    id, bron, adId, procedure: keuze(invoer.procedure ?? 'onbekend', PROCEDURES),
    dag: datum(invoer.dag ?? dagVan(nu)), stappen: { gesprek: nu.toISOString() },
    gesloten: null, aangemaaktOp: nu.toISOString(),
  };
  await opslag.zetRij(LEADS, id, rij);
  return rij;
}
export async function werkIntakeBij(opslag, id, invoer = {}, nu = new Date()) {
  const rij = await opslag.rij(LEADS, id);
  if (!rij) throw fout('Intake niet gevonden.', 404);
  const volgende = { ...rij, stappen: { ...rij.stappen } };
  if (invoer.procedure !== undefined) volgende.procedure = keuze(invoer.procedure, PROCEDURES);
  if (invoer.actie === 'heropen') volgende.gesloten = null;
  else if (invoer.actie === 'sluit') {
    volgende.gesloten = { reden: keuze(invoer.reden, REDENEN), op: nu.toISOString() };
  } else if (invoer.actie === 'stap') {
    if (rij.gesloten) throw fout('Heropen de intake eerst.', 409);
    const stap = keuze(invoer.stap, STAPPEN);
    // Brief kan direct binnenkomen; brief opvragen is geen noodzakelijke voorwaarde.
    const vereist = { 'brief-gevraagd':'gesprek', 'brief-ontvangen':'gesprek', geschikt:'brief-ontvangen', aangemeld:'geschikt', ingediend:'aangemeld' }[stap];
    if (vereist && !rij.stappen[vereist]) throw fout('Registreer eerst de voorgaande stap.', 409);
    volgende.stappen[stap] ??= nu.toISOString();
  } else if (invoer.actie !== 'procedure') throw fout('Ongeldige actie.');
  await opslag.zetRij(LEADS, id, volgende);
  return volgende;
}

export async function zetDagkosten(opslag, invoer = {}) {
  const bron = keuze(invoer.bron, ['meta', 'google']);
  const adId = advertentie(invoer.adId);
  if (!adId) throw fout('Advertentie-ID ontbreekt.');
  const dag = datum(invoer.dag);
  // Bedragen worden in eurocenten opgeslagen. Een herimport vervangt dezelfde dag-ID.
  if (!Number.isSafeInteger(invoer.centen) || invoer.centen < 0 || invoer.centen > 100000000) throw fout('Ongeldige kosten.');
  const rij = { id: [bron, adId, dag].join(':'), bron, adId, dag, centen: invoer.centen };
  await opslag.zetRij(KOSTEN, rij.id, rij);
  return rij;
}
export function vatSamen(leads, kosten, vanaf, tot) {
  datum(vanaf); datum(tot);
  if (vanaf > tot) throw fout('Begindatum ligt na einddatum.');
  const binnen = r => r.dag >= vanaf && r.dag <= tot;
  const groepen = new Map();
  const groep = (bron, adId) => {
    const sleutel = bron + ':' + adId;
    if (!groepen.has(sleutel)) groepen.set(sleutel, { bron, adId, centen: null, gesprekken: 0, gevraagd: 0, brieven: 0, geschikt: 0, aangemeld: 0, ingediend: 0, redenen: {} });
    return groepen.get(sleutel);
  };
  const intake = leads.filter(binnen);
  for (const r of intake) {
    const g = groep(r.bron, r.adId);
    g.gesprekken++;
    for (const [veld, stap] of Object.entries({ gevraagd:'brief-gevraagd', brieven:'brief-ontvangen', geschikt:'geschikt', aangemeld:'aangemeld', ingediend:'ingediend' })) if (r.stappen[stap]) g[veld]++;
    if (r.gesloten) g.redenen[r.gesloten.reden] = (g.redenen[r.gesloten.reden] || 0) + 1;
  }
  for (const r of kosten.filter(binnen)) {
    const g = groep(r.bron, r.adId);
    g.centen = (g.centen ?? 0) + r.centen;
  }
  return { vanaf, tot, groepen: [...groepen.values()], intakes: intake.sort((a,b) => b.aangemaaktOp.localeCompare(a.aangemaaktOp)) };
}

// Voorbeeldverwerking voor de toekomstige WhatsApp-webhook. Alleen bronmetadata,
// geen inhoud, nummer of ctwa_clid bewaren. Er wordt nog niets verzonden.
export function geldigeHandtekening(raw, signature, geheim) {
  if (!geheim || !/^sha256=[a-f0-9]{64}$/.test(signature || '')) return false;
  const verwacht = createHmac('sha256', geheim).update(raw).digest();
  return timingSafeEqual(verwacht, Buffer.from(signature.slice(7), 'hex'));
}
export function leesWhatsAppBronnen(payload, { telefoonId, sleutel } = {}) {
  if (!telefoonId || !sleutel || payload?.object !== 'whatsapp_business_account') return [];
  const uit = [];
  for (const entry of payload.entry || []) for (const change of entry.changes || []) {
    const v = change.value;
    if (change.field !== 'messages' || v?.metadata?.phone_number_id !== telefoonId) continue;
    for (const m of v.messages || []) {
      if (typeof m.from !== 'string' || !/^\d{5,20}$/.test(m.from) || !m.id) continue;
      const ad = m.referral?.source_type === 'ad' && /^\d{1,32}$/.test(m.referral?.source_id || '') ? m.referral.source_id : '';
      // Eén initiële intake per afzender; afleiding met een geheime sleutel.
      const id = createHmac('sha256', sleutel).update(telefoonId + ':' + m.from).digest('hex');
      uit.push({ id, bron: ad ? 'meta' : 'onbekend', adId: ad });
    }
  }
  return uit;
}
