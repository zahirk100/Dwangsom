/**
 * nubeslist.nl - webserver.
 *
 * Draait op twee manieren:
 *   - `node server.js` op een gewone server of lokaal;
 *   - als serverloze functie op Vercel, via api/[...pad].js, die `apiHandler`
 *     hergebruikt. Statische bestanden worden daar door het platform zelf
 *     geserveerd.
 */

import http from 'node:http';
import { LEADS, KOSTEN, dagVan, nieuweIntake, werkIntakeBij, zetDagkosten, vatSamen } from './src/marketing.js';
import { briefConfig, maakBriefLink, controleerBriefLink, ontvangBrief, haalBrief, verwijderBrief, voegOntvangstToe, RECEIPTS } from './src/marketing-briefcheck.js';
import { telnyxConfig, ontvangTelnyx, agentStap } from './src/marketing-telnyx.js';
import { IMPORTS, metaConfig, importeerMeta, whatsappConfig, verifieerChallenge, ontvangWhatsApp, projecteerDossiers, INTAKE_VRAGEN, intakeVolgende, registreerIntakeKeuze } from './src/marketing-integraties.js';
import { timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Store, STATUSSEN, SOORTEN, isGeldigeStatus, labelVoorStatus, labelVoorSoort, LOSSE_BAKKEN } from './src/store.js';
import { kiesOpslag } from './src/opslag.js';
import { sessieSleutel } from './src/sessie.js';
import {
  Gebruikers, ROLLEN, ROL_KLANT, COOKIE_MEDEWERKER, COOKIE_KLANT, cookieRegel,
  naarBuiten, isMedewerker, magWijzigen, magBeheren,
  SESSIEDUUR_MS, KLANTSESSIEDUUR_MS,
} from './src/gebruikers.js';
import { verstuur } from './src/mail.js';
import { loopBewakingAf, bewaakDossier } from './src/bewaker.js';
import {
  MAX_UPLOAD_BYTES, Snelheidsbegrenzer, clientIp, leesJsonBody, parseCookies,
  serveerBestand, stuurFout, stuurHtml, stuurJson, stuurLeeg, stuurTekst,
} from './src/http-util.js';
import { machtigingContext, machtigingHtml } from './src/machtiging.js';
import {
  ingebrekestellingPdf, ingebrekestellingBestandsnaam, kanIngebrekestelling,
} from './src/ingebrekestelling.js';
import { organisatiegegevens, ontbrekendeOrganisatiegegevens } from './src/organisatie.js';
import { valideerAanvraag, valideerBijwerking } from './src/validatie.js';
import { berekenDwangsom, DOSSIERSOORT } from './public/shared/dwangsom.js';
import { parseDatum, toonDatum } from './public/shared/datum.js';
import { bepaalDossiereisen, dossierStatus, stukkenVanKlant, magUploaden, NIEUWE_POST } from './public/shared/dossier.js';
import { herkenBrief, herkendeVelden, naarInvoer } from './src/briefherkenning.js';
import { leesBrief } from './src/brieflezer.js';
import { controleOverzicht, bewaardagen, STAPPEN as CONTROLESTAPPEN } from './src/controles.js';
import { BESTUURSORGANEN, ZAAKTYPEN } from './public/shared/catalogus.js';
import { claimBrief, briefBestandsnaam } from './public/shared/brief.js';
import { campagnePaden } from './public/shared/campagnes.js';
import { CAMPAGNE_PAD } from './src/campagnepagina.js';
import { kennispaginas } from './src/kennispagina.js';
import {
  maakAanmeldlink, zoekAanmeldlink, sluitAanmeldlink, trekAanmeldlinkIn,
  aanmeldlinkOverzicht, snoeiAanmeldlinks, valideerAanmelding, wathapert, REDENEN, V_AANMELDLINKS,
  geldigeLinksoort, valideerZaak, zaakVanLink, valideerContactgegevens, valideerLead,
} from './src/aanmelding.js';
import {
  geldigeGebeurtenis, normaliseerBron, kanaal, normaliseerPagina, veld, vandaagSleutel,
  laatsteDagen, overzicht, isBot, uurSleutel, huidigUur, GEBEURTENISSEN,
} from './src/meting.js';

const HIER = path.dirname(fileURLToPath(import.meta.url));
const PUBLIEK = path.join(HIER, 'public');

const POORT = Number(process.env.PORT) || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(HIER, 'data');
const OP_VERCEL = Boolean(process.env.VERCEL);

/**
 * Testschakelaar: met BEHEER_OPEN=1 is de beheeromgeving zonder wachtwoord
 * bereikbaar. Bedoeld om te kunnen proefdraaien; de omgeving laat er een
 * duidelijke waarschuwing bij zien. Vóór livegang haal je de variabele weg,
 * meer is er niet voor nodig.
 */
const BEHEER_OPEN = process.env.BEHEER_OPEN === '1';

/**
 * Welke funnel staat op /aanvraag? De nieuwe (brief uploaden) is standaard;
 * met FUNNEL=klassiek staat de oude vragenwizard daar weer. Beide blijven
 * altijd bereikbaar op hun eigen adres, zodat terugschakelen niets kost.
 */
const FUNNEL = process.env.FUNNEL === 'klassiek' ? 'klassiek' : 'nieuw';

/**
 * Harde grens per aangeleverd bestand, in base64-tekens. Drie megabyte is
 * ruim voor een gescande brief en blijft binnen wat een Redis-waarde aankan.
 * Gaan de dossiers straks naar echte bestandsopslag, dan mag dit omhoog.
 */
const MAX_BESTAND_BASE64 = 4 * 1024 * 1024;

/**
 * De sleutel waarmee de sessiecookies worden ondertekend.
 *
 * Staat SESSIE_GEHEIM niet ingesteld, dan verzint elke instantie er zelf een.
 * Lokaal is dat prima. Serverloos betekent het dat iedereen bij elke deploy
 * en soms tussendoor wordt uitgelogd, want de volgende instantie heeft een
 * andere sleutel. Daarom hoort SESSIE_GEHEIM erin vóór livegang; de
 * beheerpagina zegt dat ook.
 */
export const sessiegeheimOntbreekt = !process.env.SESSIE_GEHEIM;
const SLEUTEL = sessieSleutel(process.env);

const opslag = kiesOpslag({ dataDir: DATA_DIR });
const store = new Store({ opslag });
const gebruikers = new Gebruikers({ opslag, sleutel: SLEUTEL });

/**
 * Het adres waarop de applicatie naar buiten bereikbaar is. Nodig voor de
 * links in e-mail: daar kan geen relatief pad in.
 */
function siteUrl(req) {
  if (process.env.SITE_URL) return String(process.env.SITE_URL).replace(/\/+$/, '');
  const host = (req && req.headers && req.headers.host) || `localhost:${POORT}`;
  const schema = req && overHttps(req) ? 'https' : 'http';
  return `${schema}://${host}`;
}

/** Init gebeurt één keer, ook als er tien requests tegelijk binnenkomen. */
let initBelofte = null;
function gereed() {
  if (!initBelofte) initBelofte = store.init();
  return initBelofte;
}

const indienBegrenzer = new Snelheidsbegrenzer({ max: 20, vensterMs: 60 * 60 * 1000 });
const briefBegrenzer = new Snelheidsbegrenzer({ max: 40, vensterMs: 60 * 60 * 1000 });
const loginBegrenzer = new Snelheidsbegrenzer({ max: 8, vensterMs: 15 * 60 * 1000 });
// Veel ruimer dan de andere, en met opzet.
//
// Eén bezoeker stuurt tijdens een bezoek een handvol meldingen, dus per
// persoon is dit nooit krap. De grens moet ruim zijn om een andere reden:
// mobiel verkeer komt vaak bij tientallen tegelijk achter één adres van de
// provider vandaan, en advertentieverkeer is grotendeels mobiel. Een krappe
// grens gooit dan het verkeer weg dat je juist wilt meten, en dat is niet te
// zien: de route antwoordt altijd 204.
//
// Een grens blijft er wel, want deze route staat open en een open route die
// naar de opslag schrijft is een uitnodiging. Het ergste wat iemand ermee kan
// is tellers opblazen; de lijst gebeurtenissen is gesloten en de cijfers zijn
// met één knop weer leeg te maken.
const meetBegrenzer = new Snelheidsbegrenzer({ max: 600, vensterMs: 10 * 60 * 1000 });

// ---------------------------------------------------------------- sessie --

function overHttps(req) {
  return OP_VERCEL || String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
}

function veiligeCookie(req) {
  return process.env.SECURE_COOKIES === '1' || overHttps(req);
}

/**
 * Wie is dit? Geeft de medewerker terug die bij het cookie hoort, of null.
 *
 * Met BEHEER_OPEN=1 staat de deur open en doen we alsof er een beheerder is.
 * Dat is puur om te kunnen proefdraaien; de omgeving waarschuwt erover en het
 * mag nooit aan staan als er echte dossiers in zitten.
 */
async function huidigeMedewerker(req) {
  if (BEHEER_OPEN) {
    return { id: 'open', email: 'testmodus', naam: 'Testmodus', rol: 'beheerder', actief: true };
  }
  const cookie = parseCookies(req.headers.cookie)[COOKIE_MEDEWERKER];
  const sessie = await gebruikers.uitCookie(cookie);
  if (!sessie || !isMedewerker(sessie.gebruiker)) return null;
  // Zonder ingestelde tweede factor kom je niet verder dan het instelscherm.
  if (!sessie.gebruiker.totpBevestigdOp) return null;
  return sessie.gebruiker;
}

/** De aanvrager achter het klantcookie. */
/**
 * De aanvrager achter het klantcookie.
 *
 * Bewust geen eis dat de rol `klant` is. Iemand kan allebei zijn: een
 * medewerker die zelf te lang op een beslissing wacht, of - en zo kwam het aan
 * het licht - degene die de eerste beheerder aanmaakte en daarna met hetzelfde
 * e-mailadres een testaanvraag deed. Zijn zaak werd aan zijn bestaande account
 * gehangen, de inloglink maakte een sessie voor dat account, en het portaal
 * wees hem af op zijn rol. Zonder foutmelding, alsof de link stuk was.
 *
 * Veilig, want dit cookie wordt alleen uitgegeven na een inloglink naar dat
 * e-mailadres, en het portaal toont uitsluitend dossiers die aan deze
 * gebruiker hangen. Het geeft geen toegang tot de beheeromgeving: daar hoort
 * een eigen cookie bij, mét tweede factor.
 */
async function huidigeKlant(req) {
  const cookie = parseCookies(req.headers.cookie)[COOKIE_KLANT];
  const sessie = await gebruikers.uitCookie(cookie);
  if (!sessie || sessie.gebruiker.actief === false) return null;
  return sessie.gebruiker;
}

/** Wanneer deze instantie is opgestart; samen met de commit zegt dat genoeg. */
const GESTART_OP = new Date().toISOString();

// ----------------------------------------------------------------- routes --

async function publiekeApi(req, res, url) {
  if (url.pathname === '/api/versie' && req.method === 'GET') {
    // Zodat in één oogopslag te zien is welke versie er echt draait. Zonder
    // dit blijft "ik zie geen verandering" giswerk tussen cache, branch en
    // een mislukte deploy.
    //
    // Dit antwoord gaat als no-store de deur uit, dus het komt altijd van de
    // draaiende server en nooit uit een cache. Dat maakt het het enige
    // betrouwbare antwoord op de vraag "staat mijn wijziging er nu op?": zie
    // je hier je nieuwe commit maar op het scherm de oude pagina, dan zit het
    // in je browser en niet in de deploy.
    return stuurJson(res, 200, {
      commit: String(process.env.VERCEL_GIT_COMMIT_SHA || '').slice(0, 7) || 'lokaal',
      branch: process.env.VERCEL_GIT_COMMIT_REF || 'lokaal',
      funnel: FUNNEL,
      opslag: opslag.soort,
      // Het belangrijkste vinkje van de hele productieomgeving: onthoudt hij
      // het na een nieuwe deploy?
      opslagDuurzaam: opslag.duurzaam,
      beheerOpen: BEHEER_OPEN,
      // Zonder dit geheim verzint elke serverloze instantie zijn eigen sleutel
      // voor de sessiecookies. Dan maakt instantie A een sessie die instantie B
      // niet herkent, en kom je na het inloggen meteen weer op het inlogscherm.
      // Lokaal valt dat nooit op, want daar is er één proces.
      sessiegeheim: !sessiegeheimOntbreekt,
      marketingHandmatig: process.env.MARKETING_INTAKE !== '0' && !BEHEER_OPEN && opslag.duurzaam && !sessiegeheimOntbreekt,
      gestartOp: GESTART_OP,
      tijd: new Date().toISOString(),
    });
  }

  /**
   * Wat de browser moet weten maar niet zelf kan bepalen: het tarief. Dat
   * staat in de omgeving, en de funnel is een statisch bestand.
   */
  if (url.pathname === '/api/instellingen' && req.method === 'GET') {
    return stuurJson(res, 200, {
      TARIEF_PERCENTAGE: process.env.TARIEF_PERCENTAGE || '',
      TARIEF_VAST: process.env.TARIEF_VAST || '',
      // De Meta Pixel. Het nummer is geen geheim (het staat in elke pagina die
      // hem laadt), maar het hoort niet in de code: dan staat het vast in elke
      // omgeving, ook in een testomgeving waar je niets naar Meta wilt sturen.
      // Staat er niets ingesteld, dan komt er geen pixel en geen
      // toestemmingsvraag.
      META_PIXEL_ID: process.env.META_PIXEL_ID || '',
      META_TEST_EVENT_CODE: process.env.META_TEST_EVENT_CODE || '',
      META_PIXEL_OVERAL: process.env.META_PIXEL_OVERAL || '',
      // Google Ads: het account (AW-...) en de conversie voor een tik op de
      // WhatsApp-knop (AW-.../label). Net als bij de pixel: geen geheim, maar
      // ook niet in de code. Zonder waarde laadt er niets van Google.
      GOOGLE_ADS_ID: process.env.GOOGLE_ADS_ID || '',
      GOOGLE_ADS_WHATSAPP: process.env.GOOGLE_ADS_WHATSAPP || '',
      // De container die Google Ads zelf aanmaakt (GTM-...). Laadt net als de
      // rest pas na toestemming, en niet op pagina's met een formulier.
      GOOGLE_TAG_ID: process.env.GOOGLE_TAG_ID || '',
    });
  }

  // No tokens in URLs, no third-party tracking on the brief-check page.
  if(url.pathname==='/api/marketing-briefcheck'){
    const config=briefConfig(opslag);
    if(!config||process.env.MARKETING_INTAKE!=='1'||BEHEER_OPEN||!opslag.duurzaam)return stuurFout(res,404,'Onbekend API-pad.');
    if(req.method!=='POST')return stuurFout(res,405,'Methode niet toegestaan.');
    res.setHeader('Referrer-Policy','no-referrer');
    const limiet=briefBegrenzer.controleer(clientIp(req));
    if(!limiet.toegestaan)return stuurFout(res,429,'Probeer later opnieuw.');
    try{
      const body=await leesJsonBody(req,2600000);
      if(body.actie==='controle')return stuurJson(res,200,await controleerBriefLink(opslag,body.token));
      if(body.actie==='upload')return stuurJson(res,201,await ontvangBrief(opslag,config,body));
      return stuurFout(res,400,'Ongeldige actie.');
    }catch(err){
      const status=[400,404,409,413].includes(err.statuscode)?err.statuscode:503;
      return stuurFout(res,status,status===503?'De brief kon niet worden opgeslagen. Probeer later opnieuw.':err.message);
    }
  }

  if (url.pathname === '/api/catalogus' && req.method === 'GET') {
    return stuurJson(res, 200, { bestuursorganen: BESTUURSORGANEN, zaaktypen: ZAAKTYPEN });
  }

  if (url.pathname === '/api/berekening' && req.method === 'POST') {
    const body = await leesJsonBody(req);
    return stuurJson(res, 200, { rapport: berekenDwangsom(body.invoer || body) });
  }

  if (url.pathname === '/api/brief' && req.method === 'POST') {
    /**
     * Een mislukte upload vastleggen.
     *
     * Zonder dit is "mensen haken af bij het uploaden" een gat in de trechter
     * en verder niets. Met de reden erbij is het een lijstje waar je iets aan
     * kunt doen: een bestand dat te groot is vraagt om een andere grens, een
     * mislukte tekstherkenning om een betere uitleg bij het fotograferen, en
     * een storing om werk aan de techniek.
     *
     * Er gaat niets van de brief of van de persoon in de teller: alleen de
     * reden. In het logboek staat daarnaast de bestandssoort en hoe groot het
     * was, want juist die twee verklaren de meeste mislukkingen.
     */
    const meldMislukt = async (reden, extra = {}) => {
      console.warn('[brief] lezen mislukt:', JSON.stringify({ reden, ...extra }));
      try {
        await opslag.tel(vandaagSleutel(), veld('upload-mislukt', reden));
      } catch (err) {
        console.error('[meting] mislukte upload tellen mislukt:', err.message);
      }
    };

    const limiet = briefBegrenzer.controleer(clientIp(req));
    if (!limiet.toegestaan) {
      // Ook dit is een bezoeker die niet verder kwam. Loopt deze teller op,
      // dan zit onze eigen grens in de weg en niet het bestand.
      await meldMislukt('te-druk');
      return stuurFout(res, 429, 'Te veel brieven vanaf dit adres. Probeer het later opnieuw.');
    }

    let body;
    try {
      body = await leesJsonBody(req, MAX_UPLOAD_BYTES);
    } catch (err) {
      // Hier komt een bestand terecht dat te groot was of onderweg afbrak.
      // Vaak een foto rechtstreeks uit de camera van een nieuwe telefoon.
      await meldMislukt('te-groot', { melding: err.message });
      return stuurFout(res, err.statuscode || 400,
        'Dit bestand is te groot of de verbinding brak af. Probeer een foto van '
        + 'één pagina tegelijk, of stuur de brief als pdf.');
    }

    const gelezen = await leesBrief(body);
    if (!gelezen.gelukt) {
      await meldMislukt(gelezen.soort || 'onbekend', {
        soort: String(body.soort || '').slice(0, 40),
        bytes: typeof body.data === 'string' ? body.data.length : 0,
      });
      return stuurJson(res, 422, { fout: gelezen.reden, soort: gelezen.soort, hint: gelezen.hint });
    }

    const herkenning = herkenBrief(gelezen.tekst);
    if (!herkenning.leesbaar) {
      await meldMislukt('onleesbaar', { tekens: gelezen.tekst.length });
      return stuurJson(res, 422, { fout: herkenning.reden });
    }

    const invoer = naarInvoer(herkenning);
    // Alleen rekenen als er genoeg uit de brief kwam; anders vraagt de funnel
    // het ontbrekende alsnog.
    const rapport = invoer.zaaktype && invoer.basisdatum ? berekenDwangsom(invoer) : null;

    return stuurJson(res, 200, {
      herkenning,
      velden: herkendeVelden(herkenning),
      invoer,
      rapport,
      brief: {
        bron: gelezen.bron,
        bestandsnaam: String(body.bestandsnaam || '').slice(0, 120),
        tekens: gelezen.tekst.length,
        tekst: gelezen.tekst,
      },
    });
  }

  /**
   * Een uitgevoerde controle vastleggen, ook als er geen aanvraag van komt.
   *
   * Hier is nog geen klant en dus niets om mee in te loggen: de route staat
   * open. Daarom gaat alles door de whitelist in src/controles.js, geldt
   * dezelfde snelheidsgrens als voor het lezen van brieven, en loopt de
   * verzameling niet vol (zie snoeiControles).
   *
   * Wat hier wordt bewaard is de zaak, niet de persoon. Naam, e-mailadres en
   * rekeningnummer komen hier niet binnen en worden ook niet gevraagd.
   */
  if (url.pathname === '/api/controle' && req.method === 'POST') {
    const limiet = briefBegrenzer.controleer(clientIp(req));
    if (!limiet.toegestaan) return stuurLeeg(res);
    const body = await leesJsonBody(req, MAX_UPLOAD_BYTES);
    try {
      await store.bewaarControle(body);
    } catch (err) {
      // Meten mag nooit een reden zijn dat de bezoeker iets merkt.
      console.error('[controle] bewaren mislukt:', err.message);
    }
    return stuurLeeg(res);
  }

  if (url.pathname === '/api/aanvragen' && req.method === 'POST') {
    const limiet = indienBegrenzer.controleer(clientIp(req));
    if (!limiet.toegestaan) {
      return stuurFout(res, 429, 'Te veel aanvragen vanaf dit adres. Probeer het later opnieuw.');
    }
    const body = await leesJsonBody(req);
    const gevalideerd = valideerAanvraag(body);
    if (!gevalideerd.geldig) {
      return stuurJson(res, 422, { fout: 'De aanvraag is niet compleet.', velden: gevalideerd.fouten });
    }
    const { invoer, contact, stukken, rapport, brief, verlengbrief, brieven, handtekening, herkomst } = gevalideerd;

    // De funnel blijft anoniem: er wordt hier een account op het opgegeven
    // e-mailadres gemaakt, maar de aanvrager hoeft niets in te stellen. Hij
    // komt binnen via de link in zijn bevestigingsmail.
    let klant = null;
    try {
      klant = await gebruikers.vindOfMaakKlant({ email: contact.email, naam: contact.naam });
    } catch (err) {
      // Een account is mooi meegenomen, maar de aanvraag gaat voor.
      console.error('[funnel] account aanmaken mislukt:', err.message);
    }

    const aanvraag = await store.nieuweAanvraag({
      invoer,
      contact,
      rapport,
      stukken,
      brief,
      verlengbrief,
      brieven,
      handtekening,
      gebruikerId: klant ? klant.id : null,
      meta: {
        ingediendVia: herkomst,
        userAgent: String(req.headers['user-agent'] || '').slice(0, 200),
      },
    });

    // De controle die hieraan voorafging is nu een aanvraag geworden.
    try {
      await store.koppelControleAanAanvraag(String(body.controleSleutel || ''), aanvraag.id);
    } catch (err) {
      console.error('[controle] koppelen mislukt:', err.message);
    }

    if (klant) {
      const token = await gebruikers.maakKoppeling(klant.id, 'magic');
      await verstuur({
        aan: klant.email,
        sjabloon: 'welkom',
        gegevens: {
          naam: contact.naam,
          referentie: aanvraag.referentie,
          uitkomst: rapport && rapport.kop,
          url: `${siteUrl(req)}/mijn?t=${encodeURIComponent(token)}`,
        },
      });
    }
    // Naar kantoor, zodat niemand in de beheeromgeving hoeft te gaan kijken
    // om te weten dat er werk binnen is.
    if (process.env.KANTOOR_EMAIL) {
      await verstuur({
        aan: process.env.KANTOOR_EMAIL,
        sjabloon: 'nieuwDossier',
        gegevens: {
          referentie: aanvraag.referentie,
          instantie: invoer.organisatienaam || invoer.bestuursorgaan,
          uitkomst: (rapport && rapport.kop) || 'onbekend',
          url: `${siteUrl(req)}/beheer`,
        },
      });
    }

    return stuurJson(res, 201, {
      referentie: aanvraag.referentie,
      status: aanvraag.status,
      soort: aanvraag.soort,
      portaal: Boolean(klant),
      rapport,
    });
  }

  /**
   * Eén gebeurtenis tellen.
   *
   * Deze route staat open - hij wordt vanuit de browser aangeroepen - en
   * schrijft naar de opslag. Daarom drie sloten: een vaste lijst
   * gebeurtenissen, een vaste lijst bronnen, en een snelheidsgrens per adres.
   * Zonder die eerste kan iemand er willekeurige tellers in schrijven en zijn
   * je cijfers waardeloos.
   *
   * Er wordt niets over de bezoeker bewaard: geen ip, geen useragent, geen
   * cookie. Alleen een getal per dag per gebeurtenis per bron gaat omhoog.
   */
  if (url.pathname === '/api/meting' && req.method === 'POST') {
    // Altijd 204, ook bij onzin. Een meetroute hoort nooit een reden te zijn
    // dat er iets op het scherm misgaat, en een foutmelding zou verklappen
    // welke gebeurtenissen wel bestaan.
    if (!meetBegrenzer.controleer(clientIp(req)).toegestaan) return stuurLeeg(res);
    let body;
    try { body = await leesJsonBody(req); } catch { return stuurLeeg(res); }
    const gebeurtenis = String((body && body.g) || '');
    if (!geldigeGebeurtenis(gebeurtenis)) return stuurLeeg(res);
    // Bij de keuze over de cookie staat in het bronveld het antwoord en niet
    // het kanaal. Ook dat gaat door een vaste lijst: alles wat geen ja of nee
    // is, komt er niet in.
    const bron = gebeurtenis === 'toestemming'
      ? (String(body.b || '') === 'ja' ? 'ja' : 'nee')
      : normaliseerBron(body.b, body.v);
    const pagina = gebeurtenis === 'bezoek'
      ? normaliseerPagina(body.p, Object.keys(PAGINAS))
      : '';
    try {
      await opslag.tel(vandaagSleutel(), veld(gebeurtenis, bron, pagina));
    } catch (err) {
      // Een mislukte telling mag nooit iets kosten aan de bezoeker.
      console.error('[meting] tellen mislukt:', err.message);
    }
    return stuurLeeg(res);
  }

  /**
   * De aanmeldlink openen.
   *
   * Geeft alleen terug of de link nog werkt, en wat de aanvrager moet weten om
   * te kunnen tekenen: onze gegevens en wat onze hulp kost. De notitie die de
   * medewerker erbij zette, blijft binnen: die is voor ons, niet voor hem.
   */
  /**
   * Iemand heeft zijn zaak uitgerekend op /dwangsom-berekenen en laat zijn
   * gegevens achter.
   *
   * Dit is de kortste weg die er is: geen brief, geen burgerservicenummer, geen
   * machtiging. Die komen later via een aanmeldlink, als wij hem gesproken
   * hebben. Wat hier ontstaat is een dossier met de zaak zoals hij hem zelf
   * heeft opgegeven, plus een manier om hem te bereiken.
   *
   * De berekening wordt hier opnieuw gedaan en niet van de browser aangenomen.
   * Een bedrag dat een bezoeker zelf kan meesturen, is geen bedrag.
   */
  if (url.pathname === '/api/lead' && req.method === 'POST') {
    const limiet = indienBegrenzer.controleer(clientIp(req));
    if (!limiet.toegestaan) {
      return stuurFout(res, 429, 'Te veel aanmeldingen vanaf dit adres. Probeer het later opnieuw.');
    }
    const body = await leesJsonBody(req);

    const zaak = valideerZaak(body.zaak || {}, { verplicht: true });
    const wie = valideerLead(body);
    const velden = { ...zaak.fouten, ...wie.fouten };
    if (Object.keys(velden).length > 0) {
      return stuurJson(res, 422, { fout: 'Er ontbreekt nog iets.', velden });
    }

    const invoer = { ...zaak.gegevens, ...wie.invoer };
    const rapport = berekenDwangsom(invoer);

    // Een account alleen als er een e-mailadres is; zonder adres is er niets om
    // een dossierlink heen te sturen.
    let klant = null;
    if (wie.contact.email) {
      try {
        klant = await gebruikers.vindOfMaakKlant({ email: wie.contact.email, naam: wie.contact.naam });
      } catch (err) {
        console.error('[lead] account aanmaken mislukt:', err.message);
      }
    }

    const aanvraag = await store.nieuweAanvraag({
      invoer,
      contact: { ...wie.contact, akkoordVoorwaarden: true },
      rapport,
      stukken: {},
      handtekening: null,
      gebruikerId: klant ? klant.id : null,
      soort: null,
      historieregel: 'Zelf uitgerekend op de site en gegevens achtergelaten. '
        + 'Nog geen brief en geen machtiging; bellen of appen en daarna een aanmeldlink sturen.',
      meta: { ingediendVia: 'rekenmachine', bron: normaliseerBron(body.bron) },
    });

    await opslag.tel(vandaagSleutel(), veld('reken-lead', normaliseerBron(body.bron)));
    console.log(`[lead] ${aanvraag.referentie} via de rekenmachine (${rapport.uitkomst})`);

    return stuurJson(res, 201, {
      referentie: aanvraag.referentie,
      email: Boolean(klant),
      soort: aanvraag.soort,
      bewaaktTot: aanvraag.actiedatum || null,
    });
  }

  if (url.pathname === '/api/aanmelden' && req.method === 'GET') {
    const rij = await zoekAanmeldlink(opslag, url.searchParams.get('t'));
    const hapert = wathapert(rij);
    if (hapert) return stuurJson(res, 200, { geldig: false, reden: REDENEN[hapert] });
    return stuurJson(res, 200, {
      geldig: true,
      // Welk formulier de aanvrager krijgt, en wat wij al van hem weten. De
      // notitie van de medewerker gaat hier bewust niet in mee: daar staat
      // zijn telefoonnummer of een opmerking over het gesprek in.
      soort: rij.soort || 'aanmelding',
      zaak: rij.zaak || {},
      organisatie: organisatiegegevens(),
      TARIEF_PERCENTAGE: process.env.TARIEF_PERCENTAGE || '',
      TARIEF_VAST: process.env.TARIEF_VAST || '',
    });
  }

  /**
   * Het ingevulde aanmeldformulier.
   *
   * Hier ontstaat een dossier zonder brief en zonder berekening: die komen
   * later in de beheeromgeving erbij. Wat er wél is, is een getekende
   * machtiging met de gegevens die nodig zijn om een melding te kunnen doen.
   *
   * De link gaat pas op gebruikt nadat het dossier er echt staat. Gaat het
   * daarvoor mis, dan kan de aanvrager het gewoon nog een keer proberen in
   * plaats van ons te moeten vragen om een nieuwe link.
   */
  if (url.pathname === '/api/aanmelden' && req.method === 'POST') {
    const limiet = indienBegrenzer.controleer(clientIp(req));
    if (!limiet.toegestaan) {
      return stuurFout(res, 429, 'Te veel aanmeldingen vanaf dit adres. Probeer het later opnieuw.');
    }
    const body = await leesJsonBody(req);
    const token = String(body.t || '');
    const rij = await zoekAanmeldlink(opslag, token);
    const hapert = wathapert(rij);
    if (hapert) return stuurJson(res, 410, { fout: REDENEN[hapert] });

    const gelezen = valideerAanmelding(body);
    const linksoort = rij.soort || 'aanmelding';

    /*
     * Bij een vooraanmelding horen de vragen over de zaak erbij, en die moeten
     * er dan ook echt zijn: zonder instantie, soort zaak en datum weten wij
     * niet wanneer de instantie te laat is, en dat bewaken is het enige dat
     * wij hier beloven. Bij een gewone aanmelding wordt er niets gevraagd en
     * dus ook niets gerekend; de brief komt later.
     */
    const vooraf = linksoort === 'vooraanmelding';
    // Wat de medewerker noteerde wint van wat er uit het formulier komt. Bij
    // een nieuwe vooraanmeldlink staat de zaak er altijd al op; de velden op
    // het scherm zijn er alleen nog voor links van vóór die regel.
    const zaak = valideerZaak(
      { ...(body.zaak || {}), ...(rij.zaak || {}) },
      { verplicht: vooraf },
    );
    const fouten = { ...gelezen.fouten, ...zaak.fouten };
    if (Object.keys(fouten).length > 0) {
      return stuurJson(res, 422, { fout: 'Er ontbreekt nog iets.', velden: fouten });
    }
    const g = gelezen.gegevens;

    // De berekening draait op wat de aanvrager zelf heeft opgegeven, net als in
    // de funnel. Is er geen zaak ingevuld, dan is er ook geen rapport: liever
    // een leeg dossier dan een uitkomst die nergens op steunt.
    const invoer = vooraf ? zaakVanLink(rij, body.zaak || {}) : {};
    const rapport = vooraf ? berekenDwangsom(invoer) : null;

    // Een account alleen als er een e-mailadres is. Zonder adres is er niets om
    // een dossierlink heen te sturen, en dan is een account alleen maar een
    // lege huls.
    let klant = null;
    if (g.email) {
      try {
        klant = await gebruikers.vindOfMaakKlant({ email: g.email, naam: g.naam });
      } catch (err) {
        console.error('[aanmelding] account aanmaken mislukt:', err.message);
      }
    }

    const aanvraag = await store.nieuweAanvraag({
      invoer,
      contact: {
        naam: g.naam,
        email: g.email || '',
        geboortedatum: g.geboortedatum,
        bsn: g.bsn,
        iban: g.iban,
        akkoordVoorwaarden: true,
        // Wat de medewerker in het gesprek noteerde. Het formulier vraagt er
        // niet naar; dit scheelt de aanvrager vier vragen en ons het overtikken.
        telefoon: g.telefoon || '',
        ...(rij.contact || {}),
      },
      rapport,
      stukken: {},
      handtekening: g.handtekening,
      gebruikerId: klant ? klant.id : null,
      // Een vooraanmelding weet uit zijn eigen berekening in welke bak hij
      // hoort - meestal Vooraanmeldingen, maar blijkt de termijn tóch al
      // voorbij, dan hoort hij meteen bij het echte werk.
      soort: vooraf ? null : DOSSIERSOORT.AANMELDING,
      historieregel: vooraf
        ? 'Vooraanmelding via een link na contact via WhatsApp. De machtiging is getekend; '
          + 'wij bewaken de beslistermijn.'
        : 'Aangemeld via een aanmeldlink na contact via WhatsApp. '
          + 'De machtiging is getekend; de brief moet er nog bij.',
      meta: {
        ingediendVia: vooraf ? 'vooraanmeldlink' : 'aanmeldlink',
        notitie: rij.notitie || '',
        linkDoor: rij.door || '',
        ...(rij.marketingIntakeId ? { marketingIntakeId: rij.marketingIntakeId } : {}),
      },
    });

    await sluitAanmeldlink(opslag, token, aanvraag.referentie);
    if (rij.marketingIntakeId) {
      // Registration is successful even if the secondary marketing write fails.
      // The reference is also persisted in dossier metadata for reconciliation.
      try {
        const intake = await opslag.rij(LEADS,rij.marketingIntakeId);
        if(intake?.stappen.geschikt && !intake.stappen.aangemeld)
          await opslag.zetRij(LEADS,intake.id,{...intake,stappen:{...intake.stappen,aangemeld:aanvraag.aangemaaktOp}});
      } catch { console.warn('[marketing] aanmelding nog niet gereconcilieerd'); }
    }
    console.log(`[aanmelding] ${aanvraag.referentie} binnengekomen via een aanmeldlink`);

    if (klant) {
      try {
        const magisch = await gebruikers.maakKoppeling(klant.id, 'magic');
        await verstuur({
          aan: klant.email,
          sjabloon: vooraf ? 'vooraanmelding-bevestiging' : 'aanmelding-bevestiging',
          gegevens: {
            naam: g.naam,
            referentie: aanvraag.referentie,
            bewaaktTot: aanvraag.actiedatum ? toonDatum(parseDatum(aanvraag.actiedatum)) : '',
            url: `${siteUrl(req)}/mijn?t=${encodeURIComponent(magisch)}`,
          },
        });
      } catch (err) {
        // De aanmelding staat; een mail die niet aankomt mag dat niet omgooien.
        console.error('[aanmelding] bevestiging versturen mislukt:', err.message);
      }
    }

    return stuurJson(res, 201, {
      referentie: aanvraag.referentie,
      email: Boolean(klant),
      soort: aanvraag.soort,
      // Geen bedrag en geen belofte: alleen de datum die wij in de gaten
      // houden, als die er is.
      bewaaktTot: aanvraag.actiedatum || null,
    });
  }

  /**
   * Hetzelfde bezoek, geteld zonder javascript.
   *
   * Elke pagina heeft een plaatje van één pixel dat hierheen wijst. Dat laadt
   * altijd: het vraagt geen scripts, geen modules en geen sendBeacon. Het
   * script blijft ernaast staan, want dat weet meer - het ziet de hele url en
   * dus of er op een advertentie geklikt is. Maar het moet wel draaien, en als
   * het dat niet doet is dat aan niets te zien behalve aan cijfers die wat
   * lager uitvallen dan verwacht. Met twee tellers naast elkaar is dat wél te
   * zien.
   *
   * De pagina en de herkomst komen uit de Referer van het plaatje. Dat is onze
   * eigen pagina, met de queryreeks waarmee de bezoeker binnenkwam, dus staat
   * daar ook de klik-parameter van de advertentie in. Wat de bezoeker daarvóór
   * deed, blijft onzichtbaar: een plaatje krijgt de verwijzer van de site
   * waar hij vandaan kwam niet mee. Zoekverkeer telt hier dus als "direct".
   * Daarom is dit een controlegetal en niet de vervanger van het script.
   *
   * Er wordt niets opgeslagen dat naar een bezoeker terugleidt: de useragent
   * wordt gelezen om bots eruit te laten en daarna weggegooid.
   */
  if (url.pathname === '/api/tel' && (req.method === 'GET' || req.method === 'HEAD')) {
    // Een doorzichtige gif van 1 bij 1. Het kleinste wat een browser als
    // plaatje accepteert, en het staat hier in plaats van in een bestand zodat
    // er geen tweede verzoek en geen cache tussen zit.
    const PUNTJE = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
    const klaar = () => {
      res.writeHead(200, {
        'Content-Type': 'image/gif',
        'Content-Length': PUNTJE.length,
        // Zonder dit telt de tweede pagina van dezelfde bezoeker niet mee: de
        // browser haalt het plaatje dan uit zijn eigen cache.
        'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
        Pragma: 'no-cache',
      });
      return res.end(req.method === 'HEAD' ? undefined : PUNTJE);
    };

    if (!meetBegrenzer.controleer(clientIp(req)).toegestaan) return klaar();
    if (isBot(req.headers['user-agent'])) return klaar();

    let pad = '';
    let zoek = '';
    try {
      const vandaan = new URL(String(req.headers.referer || ''));
      pad = vandaan.pathname;
      zoek = vandaan.search;
    } catch { /* geen of een rare referer: dan tellen we hem zonder pagina */ }

    // De foutpagina meldt zich apart. Welk adres het precies was, telt niet
    // mee: dan zou iedereen met een verzonnen url zijn eigen teller kunnen
    // aanmaken. Het kanaal is genoeg om te zien dat het uit een advertentie
    // komt, en dat is de vraag die ertoe doet.
    const bestaatNiet = url.searchParams.get('niet') === '1';

    try {
      const dag = vandaagSleutel();
      await opslag.tel(dag, bestaatNiet
        ? veld('niet-gevonden', kanaal({ zoek, verwijzer: '' }))
        : veld(
          'paginaweergave',
          kanaal({ zoek, verwijzer: '' }),
          normaliseerPagina(pad, Object.keys(PAGINAS)),
        ));
      // En het uur erbij. Hierop staat de klok van het cijferscherm: een
      // dagtotaal zegt niet of er nú iets binnenkomt, en dat is precies de
      // vraag als je twijfelt of de meting het nog doet.
      await opslag.tel(dag, uurSleutel());
    } catch (err) {
      console.error('[meting] plaatje tellen mislukt:', err.message);
    }
    return klaar();
  }

  /**
   * De dagelijkse ronde van de bewaker.
   *
   * Hier hangt een geheim voor, en zonder dat geheim doet deze route niets.
   * Dat is geen extra slot maar het enige slot: wie hem wel kan aanroepen,
   * laat de applicatie mail sturen naar echte aanvragers. Een niet ingestelde
   * `CRON_GEHEIM` betekent dus dicht, niet open — anders zou een vergeten
   * variabele de deur juist openzetten.
   */
  if (url.pathname === '/api/taken/bewaking') {
    const geheim = process.env.CRON_GEHEIM || '';
    if (!geheim) return stuurFout(res, 503, 'De bewaking is niet ingesteld.');
    const meegegeven = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const a = Buffer.from(meegegeven);
    const b = Buffer.from(geheim);
    if (a.length !== b.length || !timingSafeEqual(a, b)) return stuurFout(res, 401, 'Geen toegang.');
    const uitslag = await loopBewakingAf({
      store, gebruikers, verstuur, siteUrl: siteUrl(req),
    });
    // Dezelfde ronde ruimt de onvoltooide controles op die te oud zijn
    // geworden. Bewaren zonder einddatum is geen bewaren maar verzamelen.
    uitslag.controlesOpgeruimd = await store.snoeiControles().catch((err) => {
      console.error('[controle] opruimen mislukt:', err.message);
      return 0;
    });
    console.log('[bewaker]', JSON.stringify(uitslag));
    return stuurJson(res, 200, uitslag);
  }

  return false;
}

/**
 * Laat de bewaker meteen langs één dossier gaan.
 *
 * Een aanvrager wil binnen een minuut horen dat zijn melding de deur uit is,
 * niet de volgende ochtend als de dagelijkse taak toevallig langskomt. Dit
 * mag nooit het antwoord aan de behandelaar ophouden of laten mislukken: de
 * statuswijziging is al opgeslagen, de mail is een gevolg.
 */
function meldAanKlant(dossier, req) {
  if (!dossier) return;
  const adres = siteUrl(req);
  Promise.resolve()
    .then(() => bewaakDossier(dossier, { store, gebruikers, verstuur, siteUrl: adres }))
    .catch((err) => console.error('[bewaker] direct bericht mislukt:', err.message));
}

/**
 * Het klantportaal.
 *
 * Alles hier gaat over precies één persoon: degene achter het klantcookie.
 * Elke route zoekt zijn dossiers op via `vanGebruiker`, nooit op een id uit
 * de url. Daarmee kan er geen dossier van een ander tevoorschijn komen, ook
 * niet als iemand met de adresbalk speelt.
 */
async function klantApi(req, res, url) {
  // Inloggen met een eenmalige koppeling uit de e-mail.
  if (url.pathname === '/api/mijn/koppeling' && req.method === 'POST') {
    const body = await leesJsonBody(req);
    const gebruiker = await gebruikers.verzilverKoppeling(body.token, 'magic');
    if (!gebruiker) {
      return stuurFout(res, 400, 'Deze link is verlopen of al gebruikt. Vraag een nieuwe aan.');
    }
    await gebruikers.noteerAanmelding(gebruiker.id);
    const cookie = await gebruikers.maakSessie(gebruiker, {
      ip: clientIp(req), userAgent: req.headers['user-agent'],
    });
    return stuurJson(res, 200, { ingelogd: true }, {
      'Set-Cookie': cookieRegel(COOKIE_KLANT, cookie, {
        veilig: veiligeCookie(req), duurMs: KLANTSESSIEDUUR_MS,
      }),
    });
  }

  // Een nieuwe link aanvragen.
  if (url.pathname === '/api/mijn/link' && req.method === 'POST') {
    const ip = clientIp(req);
    const limiet = loginBegrenzer.controleer(ip);
    if (!limiet.toegestaan) {
      return stuurFout(res, 429, `Te veel aanvragen. Probeer het over ${limiet.wachtSeconden} seconden opnieuw.`);
    }
    const body = await leesJsonBody(req);
    const gebruiker = await gebruikers.vindOpEmail(body.email);
    // Altijd hetzelfde antwoord, ook als dit adres niet bestaat: anders is
    // hiermee uit te vragen wie er klant is.
    if (gebruiker && gebruiker.rol === ROL_KLANT && gebruiker.actief !== false) {
      const token = await gebruikers.maakKoppeling(gebruiker.id, 'magic');
      await verstuur({
        aan: gebruiker.email,
        sjabloon: 'inloglink',
        gegevens: { url: `${siteUrl(req)}/mijn?t=${encodeURIComponent(token)}` },
      });
    }
    return stuurJson(res, 200, { verstuurd: true });
  }

  if (url.pathname === '/api/mijn/uitloggen' && req.method === 'POST') {
    await gebruikers.beeindigSessie(parseCookies(req.headers.cookie)[COOKIE_KLANT]);
    return stuurJson(res, 200, { ingelogd: false }, {
      'Set-Cookie': cookieRegel(COOKIE_KLANT, '', { verwijder: true, veilig: veiligeCookie(req) }),
    });
  }

  // Ben ik ingelogd? Bewust 200 met een vlag, geen 401: dit is een vraag,
  // geen mislukte poging, en een 401 zou in elke browserconsole als fout
  // verschijnen terwijl er niets aan de hand is.
  if (url.pathname === '/api/mijn/sessie' && req.method === 'GET') {
    const klant = await huidigeKlant(req);
    // `ingelogd: false` zei niet wáárom, en dat is precies het verschil tussen
    // twee heel andere storingen: een browser die het cookie niet bewaart of
    // niet meestuurt, en een server die het cookie wel krijgt maar niet
    // herkent. Zonder dat onderscheid is zoeken gissen.
    const cookie = parseCookies(req.headers.cookie)[COOKIE_KLANT];
    return stuurJson(res, 200, {
      ingelogd: Boolean(klant),
      reden: klant ? 'goed' : (cookie ? 'niet-herkend' : 'geen-cookie'),
      // Eén laag dieper, alleen als het cookie er wél is en toch niet wordt
      // geaccepteerd. Dat is het punt waar het zoeken anders stilvalt.
      detail: klant || !cookie ? '' : await gebruikers.waaromGeenSessie(cookie),
    });
  }

  if (!url.pathname.startsWith('/api/mijn/')) return false;

  const klant = await huidigeKlant(req);
  if (!klant) return stuurFout(res, 401, 'Niet ingelogd.');

  if (url.pathname === '/api/mijn/dossiers' && req.method === 'GET') {
    const dossiers = await store.vanGebruiker(klant.id);
    return stuurJson(res, 200, {
      gebruiker: { naam: klant.naam, email: klant.email },
      dossiers: dossiers.map(voorKlant),
    });
  }

  // De aanvrager vult zelf aan wat er nog ontbreekt. Bewust een korte lijst:
  // zijn adres en telefoonnummer mag hij wijzigen, zijn BSN en IBAN niet.
  // Die corrigeert een behandelaar, na contact.
  const aanvullen = /^\/api\/mijn\/dossiers\/([A-Za-z0-9-]+)\/gegevens$/.exec(url.pathname);
  if (aanvullen && req.method === 'POST') {
    const dossiers = await store.vanGebruiker(klant.id);
    const dossier = dossiers.find((d) => d.id === aanvullen[1]);
    if (!dossier) return stuurFout(res, 404, 'Onbekend dossier.');

    const body = await leesJsonBody(req);
    const toegestaan = ['naam', 'telefoon', 'adres', 'postcode', 'woonplaats', 'geboortedatum'];
    const contact = {};
    for (const veld of toegestaan) {
      if (veld in body) contact[veld] = String(body[veld] ?? '').trim().slice(0, 160);
    }
    const { contact: schoon, fouten, gewijzigd } = valideerBijwerking(dossier, { contact });
    if (Object.keys(fouten).length > 0) {
      return stuurJson(res, 422, { fout: 'Deze gegevens kloppen niet.', velden: fouten });
    }
    const bijgewerkt = await store.werkDossierBij(dossier.id, {
      contact: schoon,
      door: 'de aanvrager',
      toelichting: gewijzigd.length ? `Aanvrager vulde aan: ${gewijzigd.join(', ')}.` : '',
      gewijzigd,
    });
    return stuurJson(res, 200, { dossier: voorKlant(bijgewerkt) });
  }

  // Een eerder aangeleverd bestand terugkijken.
  const bestandPad = /^\/api\/mijn\/dossiers\/([A-Za-z0-9-]+)\/bestanden\/([A-Za-z0-9-]+)$/
    .exec(url.pathname);
  if (bestandPad && req.method === 'GET') {
    const dossiers = await store.vanGebruiker(klant.id);
    const dossier = dossiers.find((d) => d.id === bestandPad[1]);
    if (!dossier) return stuurFout(res, 404, 'Onbekend dossier.');
    const bestand = await store.vindBestand(dossier.id, bestandPad[2]);
    if (!bestand) return stuurFout(res, 404, 'Onbekend bestand.');
    return stuurBestandInhoud(res, bestand);
  }

  // Een gevraagd stuk aanleveren.
  const stukPad = /^\/api\/mijn\/dossiers\/([A-Za-z0-9-]+)\/stuk$/.exec(url.pathname);
  if (stukPad && req.method === 'POST') {
    const dossiers = await store.vanGebruiker(klant.id);
    const dossier = dossiers.find((d) => d.id === stukPad[1]);
    if (!dossier) return stuurFout(res, 404, 'Onbekend dossier.');

    const body = await leesJsonBody(req, MAX_UPLOAD_BYTES);
    // Alleen stukken die in deze zaak ook echt gevraagd worden.
    const gevraagd = new Set(magUploaden(dossier));
    if (!gevraagd.has(String(body.stukId))) {
      return stuurFout(res, 400, 'Dit stuk wordt in deze zaak niet gevraagd.');
    }
    const data = String(body.data || '');
    if (!data) return stuurFout(res, 400, 'Er is geen bestand meegestuurd.');
    if (data.length > MAX_BESTAND_BASE64) {
      return stuurFout(res, 413, 'Dit bestand is groter dan 3 MB. Stuur een kleinere versie.');
    }

    const bijgewerkt = await store.voegBestandToe(dossier.id, {
      stukId: body.stukId,
      bestandsnaam: body.bestandsnaam,
      mediaType: body.mediaType,
      data,
      door: 'klant',
    });
    return stuurJson(res, 200, { dossier: voorKlant(bijgewerkt) });
  }

  return false;
}

/**
 * Hetzelfde dossier, maar zonder de base64 van de bijlagen.
 *
 * Die staan voorlopig in het dossier zelf; ze meesturen zou betekenen dat
 * elke keer dat een behandelaar een dossier opent, er megabytes over de lijn
 * gaan die hij niet gebruikt. De metagegevens blijven, de inhoud komt via de
 * downloadroute.
 */
function zonderBestandsinhoud(aanvraag) {
  if (!aanvraag || !Array.isArray(aanvraag.bestanden)) return aanvraag;
  return {
    ...aanvraag,
    bestanden: aanvraag.bestanden.map(({ data, ...rest }) => ({ ...rest, bytes: Math.round((data || '').length * 0.75) })),
  };
}

/** Een opgeslagen bestand teruggeven als download. */
function stuurBestandInhoud(res, bestand) {
  const lijf = Buffer.from(bestand.data, 'base64');
  res.writeHead(200, {
    'Content-Type': bestand.mediaType || 'application/octet-stream',
    'Content-Length': lijf.length,
    // Altijd als download, nooit inline: een geüpload bestand in het domein
    // laten renderen is een onnodig risico.
    'Content-Disposition': `attachment; filename="${bestand.bestandsnaam.replace(/["\\]/g, '')}"`,
    'Cache-Control': 'private, no-store',
  });
  res.end(lijf);
  return true;
}

/**
 * Wat een dossier naar de klant mag meenemen.
 *
 * Hier zit de belangrijkste beveiliging van het portaal: een lijst met wat er
 * wél uit mag, in plaats van een lijst met wat eruit moet. Interne notities,
 * de historie, het burgerservicenummer en de behandelaarsvelden komen er zo
 * nooit in terecht, ook niet als er later een veld bijkomt.
 */
function voorKlant(ruw) {
  // Ook de aanvrager hoort de stand van vandaag te zien, niet die van de dag
  // waarop er voor het laatst gerekend is.
  const a = metVerseBerekening(ruw);
  const contact = a.contact || {};
  const eisen = bepaalDossiereisen(a);
  return {
    id: a.id,
    referentie: a.referentie,
    status: a.status,
    statusLabel: labelVoorStatus(a.status),
    aangemaaktOp: a.aangemaaktOp,
    invoer: {
      bestuursorgaan: a.invoer.bestuursorgaan,
      organisatienaam: a.invoer.organisatienaam,
      zaaktype: a.invoer.zaaktype,
      basisdatum: a.invoer.basisdatum,
      ingebrekeGesteld: Boolean(a.invoer.ingebrekeGesteld),
      ingebrekestellingDatum: a.invoer.ingebrekestellingDatum || '',
      besluitGenomen: Boolean(a.invoer.besluitGenomen),
      besluitDatum: a.invoer.besluitDatum || '',
    },
    rapport: a.rapport
      ? {
        uitkomst: a.rapport.uitkomst,
        kop: a.rapport.kop,
        samenvatting: a.rapport.samenvatting,
        beslistermijn: a.rapport.beslistermijn,
        berekening: a.rapport.berekening,
        vervolg: a.rapport.vervolg,
      }
      : null,
    afhandeling: a.afhandeling
      ? {
        bedragToegekend: a.afhandeling.bedragToegekend,
        beschikkingOp: a.afhandeling.beschikkingOp,
        uitbetaaldOp: a.afhandeling.uitbetaaldOp,
      }
      : null,
    contact: {
      naam: contact.naam || '',
      email: contact.email || '',
      telefoon: contact.telefoon || '',
      adres: contact.adres || '',
      postcode: contact.postcode || '',
      woonplaats: contact.woonplaats || '',
      geboortedatum: contact.geboortedatum || '',
      // Bewust gemaskeerd: het portaal hoeft het nooit voluit te tonen.
      bsnBekend: Boolean(contact.bsn),
      ibanBekend: Boolean(contact.iban),
    },
    ontbreekt: eisen.gegevens
      .filter((g) => g.verplicht && !String(contact[g.id] || '').trim())
      .map((g) => ({ id: g.id, label: g.label, reden: g.reden })),
    // Welke stukken deze zaak nodig heeft, en wat er al binnen is. Per
    // zaaktype anders; die regel staat in shared/dossier.js.
    stukken: stukkenVanKlant(a).map((stuk) => ({
      id: stuk.id,
      label: stuk.label,
      uitleg: stuk.uitleg,
      verplicht: stuk.verplicht,
      binnen: Boolean((a.stukken || {})[stuk.id]),
      bestanden: (a.bestanden || [])
        .filter((b) => b.stukId === stuk.id)
        .map((b) => ({ id: b.id, bestandsnaam: b.bestandsnaam, aangemaaktOp: b.aangemaaktOp })),
    })),
    // Post die de aanvrager zelf van de instantie kreeg en bij ons neerlegde.
    nieuwePost: (a.bestanden || [])
      .filter((b) => b.stukId === NIEUWE_POST)
      .map((b) => ({ id: b.id, bestandsnaam: b.bestandsnaam, aangemaaktOp: b.aangemaaktOp })),
    machtigingGetekend: Boolean(a.machtiging && a.machtiging.ondertekendOp),
  };
}

async function beheerApi(req, res, url) {
  // ------------------------------------------------------------ inloggen --

  if (url.pathname === '/api/beheer/sessie' && req.method === 'GET') {
    const medewerker = await huidigeMedewerker(req);
    // Wie wel een geldig cookie heeft maar nog geen tweede factor, moet dat
    // eerst instellen. Dat is een aparte staat, geen fout.
    const halve = medewerker ? null : await gebruikers.uitCookie(
      parseCookies(req.headers.cookie)[COOKIE_MEDEWERKER],
    );
    return stuurJson(res, 200, {
      ingelogd: Boolean(medewerker),
      open: BEHEER_OPEN,
      gebruiker: naarBuiten(medewerker),
      tweefactorNodig: Boolean(halve && isMedewerker(halve.gebruiker) && !halve.gebruiker.totpBevestigdOp),
      eersteStart: await gebruikers.isLeeg(),
      rollen: ROLLEN,
      serverloos: OP_VERCEL,
      opslagDuurzaam: opslag.duurzaam,
    });
  }

  /** De allereerste beheerder, zolang er nog geen enkele medewerker is. */
  if (url.pathname === '/api/beheer/eerste-beheerder' && req.method === 'POST') {
    if (!(await gebruikers.isLeeg())) return stuurFout(res, 409, 'Er is al een beheerder ingesteld.');
    const body = await leesJsonBody(req);
    try {
      const gebruiker = await gebruikers.maakEersteBeheerder({
        email: body.email, naam: body.naam, wachtwoord: body.wachtwoord,
      });
      const cookie = await gebruikers.maakSessie(gebruiker, {
        ip: clientIp(req), userAgent: req.headers['user-agent'],
      });
      return stuurJson(res, 201, { gebruiker: naarBuiten(gebruiker) }, {
        'Set-Cookie': cookieRegel(COOKIE_MEDEWERKER, cookie, { veilig: veiligeCookie(req) }),
      });
    } catch (err) {
      return stuurFout(res, 400, err.message);
    }
  }

  if (url.pathname === '/api/beheer/login' && req.method === 'POST') {
    if (BEHEER_OPEN) return stuurJson(res, 200, { ingelogd: true, open: true });
    const ip = clientIp(req);
    const limiet = loginBegrenzer.controleer(ip);
    if (!limiet.toegestaan) {
      return stuurFout(res, 429, `Te veel inlogpogingen. Probeer het over ${limiet.wachtSeconden} seconden opnieuw.`);
    }
    const body = await leesJsonBody(req);
    const uitslag = await gebruikers.controleerWachtwoord(body.email, body.wachtwoord);
    if (uitslag.fout) return stuurFout(res, 401, uitslag.fout);

    const gebruiker = uitslag.gebruiker;
    // Heeft hij tweefactor aan staan, dan moet de code er nu bij.
    if (gebruiker.totpBevestigdOp) {
      if (!body.code) return stuurJson(res, 200, { tweefactorNodig: true });
      if (!(await gebruikers.controleerTweedeFactor(gebruiker, body.code))) {
        return stuurJson(res, 401, { fout: 'Die code klopt niet.', tweefactorNodig: true });
      }
    }
    loginBegrenzer.herstel(ip);
    await gebruikers.noteerAanmelding(gebruiker.id);
    const cookie = await gebruikers.maakSessie(gebruiker, {
      ip, userAgent: req.headers['user-agent'],
    });
    return stuurJson(res, 200, {
      ingelogd: true,
      gebruiker: naarBuiten(gebruiker),
      // Nog geen tweede factor? Dan komt hij binnen op het instelscherm.
      tweefactorInstellen: !gebruiker.totpBevestigdOp,
    }, { 'Set-Cookie': cookieRegel(COOKIE_MEDEWERKER, cookie, { veilig: veiligeCookie(req) }) });
  }

  if (url.pathname === '/api/beheer/logout' && req.method === 'POST') {
    await gebruikers.beeindigSessie(parseCookies(req.headers.cookie)[COOKIE_MEDEWERKER]);
    return stuurJson(res, 200, { ingelogd: false }, {
      'Set-Cookie': cookieRegel(COOKIE_MEDEWERKER, '', { verwijder: true, veilig: veiligeCookie(req) }),
    });
  }

  /** Een uitnodiging inwisselen: wachtwoord kiezen en meteen ingelogd zijn. */
  if (url.pathname === '/api/beheer/uitnodiging' && req.method === 'POST') {
    const body = await leesJsonBody(req);
    const gebruiker = await gebruikers.verzilverKoppeling(body.token, 'uitnodiging');
    if (!gebruiker) return stuurFout(res, 400, 'Deze uitnodiging is verlopen of al gebruikt.');
    try {
      await gebruikers.zetWachtwoord(gebruiker.id, body.wachtwoord);
    } catch (err) {
      return stuurFout(res, 400, err.message);
    }
    const cookie = await gebruikers.maakSessie(gebruiker, {
      ip: clientIp(req), userAgent: req.headers['user-agent'],
    });
    return stuurJson(res, 200, { gebruiker: naarBuiten(gebruiker), tweefactorInstellen: true }, {
      'Set-Cookie': cookieRegel(COOKIE_MEDEWERKER, cookie, { veilig: veiligeCookie(req) }),
    });
  }

  // ------------------------------------------------- tweefactor instellen --
  // Hiervoor is een halve sessie genoeg: je bent wel wie je zegt, maar je
  // komt pas bij de dossiers zodra de tweede factor staat.

  if (url.pathname.startsWith('/api/beheer/tweefactor')) {
    if (BEHEER_OPEN) return stuurFout(res, 400, 'In testmodus is tweefactor niet van toepassing.');
    const sessie = await gebruikers.uitCookie(parseCookies(req.headers.cookie)[COOKIE_MEDEWERKER]);
    if (!sessie || !isMedewerker(sessie.gebruiker)) return stuurFout(res, 401, 'Niet ingelogd.');

    if (url.pathname === '/api/beheer/tweefactor/start' && req.method === 'POST') {
      const { geheim, url: otpauth } = await gebruikers.begingTweefactor(sessie.gebruiker.id);
      return stuurJson(res, 200, { geheim, otpauth });
    }
    if (url.pathname === '/api/beheer/tweefactor/bevestig' && req.method === 'POST') {
      const body = await leesJsonBody(req);
      try {
        const herstelcodes = await gebruikers.bevestigTweefactor(sessie.gebruiker.id, body.code);
        return stuurJson(res, 200, { herstelcodes });
      } catch (err) {
        return stuurFout(res, 400, err.message);
      }
    }
    return false;
  }

  if (!url.pathname.startsWith('/api/beheer/')) return false;

  // --------------------------------------------------------- vanaf hier ---
  // Alles hieronder vereist een volwaardige sessie: medewerker, actief, met
  // tweede factor.
  const ik = await huidigeMedewerker(req);
  if (!ik) return stuurFout(res, 401, 'Niet ingelogd.');

  /** Voor alles wat iets verandert. Een meekijker mag alleen lezen. */
  const magNietWijzigen = () => (magWijzigen(ik)
    ? null
    : stuurFout(res, 403, 'Je account mag alleen meekijken, niet wijzigen.'));


  // Handmatige marketingmodule uitsluitend achter medewerkerlogin + tweede factor.
  // Externe koppelingen blijven expliciet opt-in.
  if (url.pathname === '/api/beheer/marketing' || url.pathname === '/api/beheer/marketing/intakes' || url.pathname === '/api/beheer/marketing/kosten' || url.pathname === '/api/beheer/marketing/link' || url.pathname === '/api/beheer/marketing/meta-import' || url.pathname === '/api/beheer/marketing/intake-preview' || url.pathname === '/api/beheer/marketing/intake-actie' || url.pathname === '/api/beheer/marketing/agent-preview' || url.pathname === '/api/beheer/marketing/briefcheck') {
    res.setHeader('Cache-Control', 'no-store');
    if (process.env.MARKETING_INTAKE === '0' || BEHEER_OPEN || !opslag.duurzaam || sessiegeheimOntbreekt) {
      return stuurFout(res, 503, 'Marketing & Intake is niet geactiveerd of de opslag/sessie is niet geschikt.');
    }
    try {
      if (url.pathname === '/api/beheer/marketing' && req.method === 'GET') {
        const tot = url.searchParams.get('tot') || dagVan();
        const vanaf = url.searchParams.get('vanaf') || dagVan(new Date(Date.now() - 29 * 86400000));
        const intakes = projecteerDossiers(voegOntvangstToe(await opslag.rijen(LEADS), await opslag.rijen(RECEIPTS)), await opslag.rijen(V_AANMELDLINKS), await opslag.haalAlle());
        return stuurJson(res, 200, { ...vatSamen(intakes, await opslag.rijen(KOSTEN), vanaf, tot), magWijzigen: magWijzigen(ik),
          metaGereed: process.env.MARKETING_INTAKE === '1' && Boolean(metaConfig()), magImporteren: magBeheren(ik), laatsteImport: await opslag.rij(IMPORTS,'meta'), whatsappGereed: process.env.MARKETING_INTAKE === '1' && Boolean(whatsappConfig()), telnyxTestGereed: process.env.MARKETING_INTAKE === '1' && Boolean(telnyxConfig()), briefcheckGereed: process.env.MARKETING_INTAKE === '1' && Boolean(briefConfig(opslag)), protocol: INTAKE_VRAGEN });
      }
      if (url.pathname === '/api/beheer/marketing/agent-preview' && req.method === 'POST') {
        const body = await leesJsonBody(req);
        if(typeof body.invoer !== 'string'||body.invoer.length>500)return stuurFout(res,400,'Gebruik maximaal 500 fictieve tekens.');
        return stuurJson(res,200,agentStap(body.staat,body.invoer,body.media===true));
      }
      if (url.pathname === '/api/beheer/marketing/intake-preview' && req.method === 'POST') {
        const body = await leesJsonBody(req);
        const staat = body.keuze === undefined ? 'start' : intakeVolgende(body.staat,body.keuze);
        return stuurJson(res,200,{staat,...INTAKE_VRAGEN[staat]});
      }
      if (url.pathname === '/api/beheer/marketing/meta-import' && req.method === 'POST') {
        if(process.env.MARKETING_INTAKE !== '1')return stuurFout(res,503,'Meta-import is niet geactiveerd.');
        if (!magBeheren(ik)) return stuurFout(res,403,'Alleen een beheerder kan Meta-kosten importeren.');
        const body = await leesJsonBody(req);
        return stuurJson(res,200,await importeerMeta(opslag,metaConfig(),body));
      }
      if (!magWijzigen(ik)) return stuurFout(res, 403, 'Je mag alleen meekijken.');
      if(url.pathname==='/api/beheer/marketing/briefcheck'){
        const config=briefConfig(opslag);
        if(process.env.MARKETING_INTAKE !== '1'||!config)return stuurFout(res,503,'Briefcheck is niet geconfigureerd.');
        if(req.method==='GET'){
          const file=await haalBrief(opslag,config,url.searchParams.get('id'));
          res.writeHead(200,{'Content-Type':'application/octet-stream','Content-Disposition':'attachment; filename="uwv-brief.'+file.ext+'"','Content-Length':file.buffer.length,'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'});
          return res.end(file.buffer);
        }
        const body=await leesJsonBody(req);
        if(req.method==='POST'){
          const base=process.env.SITE_URL;
          let origin;try{origin=new URL(base);if(origin.protocol!=='https:'||origin.username||origin.password)throw Error();}catch{return stuurFout(res,503,'Stel eerst de vaste HTTPS SITE_URL in.');}
          const link=await maakBriefLink(opslag,body.id);
          return stuurJson(res,201,{url:origin.origin+'/briefcheck#'+link.token,verlooptOp:link.verlooptOp});
        }
        if(req.method==='DELETE')return stuurJson(res,200,await verwijderBrief(opslag,body.id));
        return stuurFout(res,405,'Methode niet toegestaan.');
      }
      if (req.method === 'POST' && url.pathname === '/api/beheer/marketing/intake-actie') {
        const body = await leesJsonBody(req);
        return stuurJson(res,200,await registreerIntakeKeuze(opslag,String(body.id||''),body.keuze));
      }
      if (req.method === 'POST' && url.pathname === '/api/beheer/marketing/link') {
        const body = await leesJsonBody(req);
        const rij = await opslag.rij(LEADS, String(body.id || ''));
        if (!rij) return stuurFout(res, 404, 'Intake niet gevonden.');
        if (!rij.stappen.geschikt || rij.gesloten || rij.linkId) return stuurFout(res, 409, 'Alleen een open, geschikt dossier zonder eerdere link kan een link krijgen.');
        const { token, link } = await maakAanmeldlink(opslag, { soort: 'aanmelding', door: ik.email, notitie: 'Marketing-intake', marketingIntakeId: rij.id });
        await opslag.zetRij(LEADS, rij.id, { ...rij, linkId: link.id });
        return stuurJson(res, 201, { url: siteUrl(req) + '/aanmelden?t=' + encodeURIComponent(token), verlooptOp: link.verlooptOp });
      }
      if (req.method === 'POST' && url.pathname === '/api/beheer/marketing/intakes') {
        const body = await leesJsonBody(req);
        return stuurJson(res, 201, await nieuweIntake(opslag, body));
      }
      if (req.method === 'PATCH' && url.pathname === '/api/beheer/marketing/intakes') {
        const body = await leesJsonBody(req);
        if(body.actie==='stap'&&body.stap==='geschikt'){
          const r=await opslag.rij(LEADS,String(body.id||''));
          const o=r&&await opslag.rij(RECEIPTS,r.id);
          if(o&&!r.gesloten&&!r.stappen['brief-ontvangen'])await werkIntakeBij(opslag,r.id,{actie:'stap',stap:'brief-ontvangen'},new Date(o.ontvangenOp));
        }
        if(body.actie === 'stap' && body.stap === 'ingediend'){
          const r = await opslag.rij(LEADS,String(body.id||''));
          if(r && !r.stappen.aangemeld && !r.gesloten){
            const [p] = projecteerDossiers([r],await opslag.rijen(V_AANMELDLINKS),await opslag.haalAlle());
            if(p.stappen.aangemeld)await opslag.zetRij(LEADS,r.id,{...r,stappen:{...r.stappen,aangemeld:p.stappen.aangemeld}});
          }
        }
        return stuurJson(res, 200, await werkIntakeBij(opslag, String(body.id || ''), body));
      }
      if (req.method === 'PUT' && url.pathname === '/api/beheer/marketing/kosten') {
        return stuurJson(res, 200, await zetDagkosten(opslag, await leesJsonBody(req)));
      }
      return stuurFout(res, 405, 'Methode niet toegestaan.');
    } catch (err) {
      const status = err.statuscode;
      return stuurFout(res, [400, 404, 409, 502, 503].includes(status) ? status : 500,
        [400, 404, 409, 502, 503].includes(status) ? err.message : 'Marketinggegevens konden niet worden verwerkt.');
    }
  }

  // ----------------------------------------------------- medewerkers ------

  if (url.pathname === '/api/beheer/medewerkers' && req.method === 'GET') {
    if (!magBeheren(ik)) return stuurFout(res, 403, 'Alleen een beheerder kan accounts bekijken.');
    return stuurJson(res, 200, {
      medewerkers: (await gebruikers.medewerkers()).map(naarBuiten),
      rollen: ROLLEN,
      ik: naarBuiten(ik),
    });
  }

  if (url.pathname === '/api/beheer/medewerkers' && req.method === 'POST') {
    if (!magBeheren(ik)) return stuurFout(res, 403, 'Alleen een beheerder kan accounts aanmaken.');
    const body = await leesJsonBody(req);
    try {
      const { gebruiker, uitnodiging } = await gebruikers.nodigMedewerkerUit({
        email: body.email, naam: body.naam, rol: body.rol, door: ik.id,
      });
      const link = `${siteUrl(req)}/beheer?uitnodiging=${encodeURIComponent(uitnodiging)}`;
      const mail = await verstuur({
        aan: gebruiker.email,
        sjabloon: 'uitnodiging',
        gegevens: { naam: gebruiker.naam, rol: gebruiker.rol, url: link, door: ik.naam || ik.email },
      });
      return stuurJson(res, 201, {
        medewerker: naarBuiten(gebruiker),
        // Gaat er geen mail de deur uit, dan moet de beheerder de link zelf
        // kunnen doorgeven. Anders staat er een account dat niemand kan openen.
        uitnodigingslink: mail.soort === 'logboek' || !mail.gelukt ? link : null,
        mail,
      });
    } catch (err) {
      return stuurFout(res, 400, err.message);
    }
  }

  const medewerkerPad = /^\/api\/beheer\/medewerkers\/([A-Za-z0-9-]+)$/.exec(url.pathname);
  if (medewerkerPad && req.method === 'PATCH') {
    if (!magBeheren(ik)) return stuurFout(res, 403, 'Alleen een beheerder kan accounts wijzigen.');
    const body = await leesJsonBody(req);
    try {
      let gebruiker;
      if (typeof body.rol === 'string') gebruiker = await gebruikers.wijzigRol(medewerkerPad[1], body.rol, ik.id);
      if (typeof body.actief === 'boolean') {
        gebruiker = await gebruikers.zetActief(medewerkerPad[1], body.actief, ik.id);
      }
      if (!gebruiker) return stuurFout(res, 400, 'Niets om te wijzigen.');
      return stuurJson(res, 200, { medewerker: naarBuiten(gebruiker) });
    } catch (err) {
      return stuurFout(res, 400, err.message);
    }
  }

  if (url.pathname === '/api/beheer/aanvragen' && req.method === 'GET') {
    const aanvragen = await store.lijst({
      status: url.searchParams.get('status'),
      zoek: url.searchParams.get('zoek'),
      bestuursorgaan: url.searchParams.get('bestuursorgaan'),
      soort: url.searchParams.get('soort'),
      actie: url.searchParams.get('actie'),
    });
    return stuurJson(res, 200, {
      aanvragen: aanvragen.map(samenvatting),
      statussen: STATUSSEN,
      soorten: SOORTEN,
      statistieken: await store.statistieken(),
      opslag: { soort: opslag.soort, duurzaam: opslag.duurzaam, omschrijving: opslag.omschrijving },
      open: BEHEER_OPEN,
    });
  }

  /**
   * Een aanmeldlink maken voor iemand die via WhatsApp is binnengekomen.
   *
   * Het token komt hier één keer langs en wordt nergens bewaard: in de opslag
   * staat alleen de hash. Sluit de medewerker het venster voordat hij de link
   * heeft gekopieerd, dan maakt hij gewoon een nieuwe. Dat is vervelender dan
   * hem kunnen terugkijken, maar een lijst met werkende links naar
   * machtigingsformulieren is precies wat je niet wilt bewaren.
   */
  if (url.pathname === '/api/beheer/aanmeldlinks' && req.method === 'POST') {
    if (!magWijzigen(ik)) return stuurFout(res, 403, 'Je mag geen aanmeldlink maken.');
    const body = await leesJsonBody(req).catch(() => ({}));
    const soort = geldigeLinksoort(body.soort);

    /*
     * Bij een vooraanmelding worden de zaakgegevens hier gevraagd en nergens
     * anders. Dat is een keuze over wie het werk doet: de medewerker heeft de
     * aanvrager toch al aan de lijn, en elke vraag die daar wordt beantwoord
     * is er één minder op een telefoonscherm. Een vooraanmelding zonder deze
     * gegevens zou bovendien een dossier opleveren dat niets bewaakt, en dat
     * is precies het dossier dat blijft liggen.
     *
     * Weet je de zaak nog niet? Stuur dan een gewone aanmeldlink; daar hangen
     * wij de brief later zelf bij.
     */
    const zaak = valideerZaak(body.zaak || {}, { verplicht: soort === 'vooraanmelding' });
    // Adres en telefoonnummer eist UWV in een melding per brief. Alles wat hier
    // uit het gesprek wordt meegegeven, hoeft niemand later over te tikken.
    const gegevens = valideerContactgegevens(body.contact || {});
    const velden = { ...zaak.fouten, ...gegevens.fouten };
    if (Object.keys(velden).length > 0) {
      return stuurJson(res, 422, { fout: 'Deze gegevens kloppen niet.', velden });
    }

    const { token, link } = await maakAanmeldlink(opslag, {
      notitie: body.notitie,
      door: ik.email,
      soort,
      zaak: zaak.gegevens,
      contact: gegevens.gegevens,
    });
    console.log(`[aanmelding] ${soort}link gemaakt door ${ik.email}`);
    return stuurJson(res, 201, {
      url: `${siteUrl(req)}/aanmelden?t=${encodeURIComponent(token)}`,
      verlooptOp: link.verlooptOp,
      id: link.id,
      soort: link.soort,
      zaak: link.zaak,
      notitie: link.notitie,
    });
  }

  if (url.pathname === '/api/beheer/aanmeldlinks' && req.method === 'GET') {
    if (!isMedewerker(ik)) return stuurFout(res, 403, 'Geen toegang.');
    return stuurJson(res, 200, { links: await aanmeldlinkOverzicht(opslag) });
  }

  if (url.pathname === '/api/beheer/aanmeldlinks' && req.method === 'DELETE') {
    if (!magWijzigen(ik)) return stuurFout(res, 403, 'Je mag geen aanmeldlink intrekken.');
    const id = url.searchParams.get('id');
    if (!id) return stuurFout(res, 400, 'Geen link opgegeven.');
    const bij = await trekAanmeldlinkIn(opslag, id);
    if (!bij) return stuurFout(res, 404, 'Deze link bestaat niet (meer).');
    return stuurJson(res, 200, { link: bij });
  }

  if (url.pathname === '/api/beheer/metingen' && req.method === 'GET') {
    const aantalDagen = Math.min(Math.max(Number(url.searchParams.get('dagen')) || 30, 1), 120);
    const dagen = laatsteDagen(aantalDagen);
    const ruw = [];
    for (const dag of dagen) {
      ruw.push({ dag, tellingen: await opslag.tellingen(dag).catch(() => ({})) });
    }
    return stuurJson(res, 200, {
      vanaf: dagen[0], tot: dagen[dagen.length - 1],
      gebeurtenissen: GEBEURTENISSEN,
      // Zonder dit is een leeg scherm niet te duiden. Tellers die in het
      // geheugen van een serverloze functie staan, zijn weg zodra die functie
      // afkoelt; je ziet dan nul bezoekers terwijl er wel degelijk verkeer
      // was. Dat hoort op het scherm te staan en niet in een logboek.
      opslag: { soort: opslag.soort, duurzaam: opslag.duurzaam, omschrijving: opslag.omschrijving },
      versie: {
        commit: String(process.env.VERCEL_GIT_COMMIT_SHA || '').slice(0, 7) || 'lokaal',
        branch: process.env.VERCEL_GIT_COMMIT_REF || 'lokaal',
      },
      nu: new Date().toISOString(),
      vandaag: vandaagSleutel(),
      uur: huidigUur(),
      ...overzicht(ruw),
    });
  }

  /**
   * De controles die geen aanvraag werden.
   *
   * De tellers in /api/beheer/metingen zeggen hoevéél er afhaken; dit zegt
   * met wat voor zaak. Alleen voor ingelogde medewerkers, en de brieftekst
   * gaat er pas mee als er om één controle wordt gevraagd.
   */
  if (url.pathname === '/api/beheer/controles' && req.method === 'GET') {
    const alle = await store.controles();
    const sleutel = url.searchParams.get('sleutel');
    if (sleutel) {
      const een = alle.find((rij) => rij.sleutel === sleutel);
      if (!een) return stuurFout(res, 404, 'Deze controle bestaat niet (meer).');
      return stuurJson(res, 200, { controle: een });
    }
    return stuurJson(res, 200, {
      overzicht: controleOverzicht(alle),
      bewaardagen: bewaardagen(),
      stappen: CONTROLESTAPPEN,
      controles: alle.slice(0, 200).map(({ brieven, ...rest }) => ({
        ...rest,
        brieftekens: (brieven || []).reduce((som, b) => som + (b.tekst || '').length, 0),
      })),
    });
  }

  if (url.pathname === '/api/beheer/controles' && req.method === 'DELETE') {
    const sleutel = url.searchParams.get('sleutel');
    if (!sleutel) return stuurFout(res, 400, 'Geen controle opgegeven.');
    await store.verwijderControle(sleutel);
    return stuurLeeg(res);
  }

  /**
   * De meting op nul zetten.
   *
   * Voor het moment waarop de advertenties aangaan: alles wat ervoor is
   * geteld is testverkeer van onszelf, en dat maakt elke verhouding
   * waardeloos.
   *
   * Onomkeerbaar, dus met dezelfde afspraak als bij het verwijderen van een
   * dossier: alleen een beheerder, en het woord moet worden overgetypt. Dat
   * maakt een misklik onmogelijk. Dossiers en aanvragen blijven staan; dit
   * wist tellers en controles, geen klanten.
   */
  if (url.pathname === '/api/beheer/metingen' && req.method === 'DELETE') {
    if (!magBeheren(ik)) {
      return stuurFout(res, 403, 'Alleen een beheerder kan de cijfers leegmaken.');
    }
    const body = await leesJsonBody(req).catch(() => ({}));
    if (String(body.bevestiging || '').trim().toUpperCase() !== 'LEEGMAKEN') {
      return stuurFout(res, 400, 'Typ LEEGMAKEN over om te bevestigen.');
    }
    const weg = await store.wisMeting();
    console.log(`[beheer] cijfers leeggemaakt door ${ik.email}`
      + ` (${weg.dagen} dagen, ${weg.controles} controles)`);
    return stuurJson(res, 200, weg);
  }

  if (url.pathname === '/api/beheer/export.csv' && req.method === 'GET') {
    const rijen = await store.lijst({ status: url.searchParams.get('status') });
    return stuurTekst(res, 200, naarCsv(rijen), {
      'Content-Disposition': 'attachment; filename="dwangsom-aanvragen.csv"',
    });
  }

  const detail = /^\/api\/beheer\/aanvragen\/([A-Za-z0-9-]+)((?:\/[a-z-]+)(?:\/[A-Za-z0-9-]+)?)?$/
    .exec(url.pathname);
  if (detail) {
    const aanvraag = await store.vind(detail[1]);
    if (!aanvraag) return stuurFout(res, 404, 'Aanvraag niet gevonden.');
    const subpad = detail[2];

    if (!subpad && req.method === 'GET') {
      const vers = metVerseBerekening(aanvraag);
      return stuurJson(res, 200, {
        aanvraag: zonderBestandsinhoud(vers),
        statussen: STATUSSEN,
        soorten: SOORTEN,
        eisen: bepaalDossiereisen(vers),
        machtiging: {
          ...(aanvraag.machtiging || {}),
          ontbrekendeGegevens: machtigingContext(aanvraag, organisatiegegevens()).ontbreekt,
          ontbrekendeOrganisatiegegevens: ontbrekendeOrganisatiegegevens(),
        },
      });
    }

    if (!subpad && req.method === 'DELETE') {
      // Verwijderen is de enige onomkeerbare handeling hier, en daarom de
      // enige die een behandelaar niet mag. Een verkeerd gezette status draai
      // je terug; een weggegooid dossier niet.
      if (!magBeheren(ik)) {
        return stuurFout(res, 403, 'Alleen een beheerder kan een dossier verwijderen.');
      }
      // De referentie moet meegestuurd worden en kloppen. Dat maakt een
      // misklik onmogelijk: je kunt niet per ongeluk het verkeerde dossier
      // raken als je de naam ervan hebt moeten meesturen.
      const body = await leesJsonBody(req).catch(() => ({}));
      if (String(body.referentie || '') !== aanvraag.referentie) {
        return stuurFout(res, 400, 'Geef het referentienummer mee om te bevestigen.');
      }
      const uitslag = await store.verwijderAanvraag(aanvraag.id);
      console.log(`[beheer] dossier ${uitslag.referentie} verwijderd door ${ik.email}`
        + ` (${uitslag.bestanden} bijlagen)`);
      return stuurJson(res, 200, uitslag);
    }

    if (!subpad && req.method === 'PATCH') {
      const nee = magNietWijzigen(); if (nee) return nee;
      const body = await leesJsonBody(req);
      if (!isGeldigeStatus(body.status)) return stuurFout(res, 400, 'Onbekende status.');
      const bijgewerkt = await store.wijzigStatus(aanvraag.id, body.status, ik.naam || ik.email);
      meldAanKlant(bijgewerkt, req);
      return stuurJson(res, 200, { aanvraag: zonderBestandsinhoud(bijgewerkt) });
    }

    if (subpad === '/notities' && req.method === 'POST') {
      const nee = magNietWijzigen(); if (nee) return nee;
      const body = await leesJsonBody(req);
      const tekst = String(body.tekst || '').trim().slice(0, 2000);
      if (!tekst) return stuurFout(res, 400, 'Notitie is leeg.');
      return stuurJson(res, 200, { aanvraag: zonderBestandsinhoud(await store.voegNotitieToe(aanvraag.id, tekst, ik.naam || ik.email)) });
    }

    // Wat de aanvrager zelf aanleverde, hier terug te lezen. Zonder deze route
    // komt zijn upload in een la die niemand opent, en dat is erger dan geen
    // uploadknop.
    const bestandPad = /^\/bestanden\/([A-Za-z0-9-]+)$/.exec(subpad || '');
    if (bestandPad && req.method === 'GET') {
      // Via de store: de metagegevens staan in het dossier, de bytes in een
      // eigen rij.
      const bestand = await store.vindBestand(aanvraag.id, bestandPad[1]);
      if (!bestand) return stuurFout(res, 404, 'Onbekend bestand.');
      return stuurBestandInhoud(res, bestand);
    }

    if (subpad === '/machtiging' && req.method === 'GET') {
      return stuurHtml(res, 200, machtigingHtml(aanvraag, organisatiegegevens()));
    }

    if (subpad === '/machtiging' && req.method === 'POST') {
      const nee = magNietWijzigen(); if (nee) return nee;
      const body = await leesJsonBody(req);
      const bijgewerkt = await store.werkMachtigingBij(aanvraag.id, body.actie, ik.naam || ik.email);
      if (!bijgewerkt) return stuurFout(res, 400, 'Onbekende actie voor de machtiging.');
      return stuurJson(res, 200, { aanvraag: zonderBestandsinhoud(bijgewerkt) });
    }

    /**
     * De ingebrekestelling als afdrukbare brief.
     *
     * Dezelfde vorm als de machtiging: een pagina die je afdrukt of als pdf
     * bewaart. Ontbreekt er een gegeven, dan staat er een invulregel én een
     * waarschuwing bovenaan - nooit een verzonnen datum of nummer, want een
     * verkeerde datum in deze brief kost de aanvrager zijn hele vordering.
     */
    if (subpad === '/ingebrekestelling' && req.method === 'GET') {
      const pdf = ingebrekestellingPdf(aanvraag, organisatiegegevens());
      res.writeHead(200, {
        'Content-Type': 'application/pdf',
        'Content-Length': pdf.length,
        // inline: hij opent in het scherm in plaats van in de map Downloads.
        'Content-Disposition':
          `inline; filename="${ingebrekestellingBestandsnaam(aanvraag.referentie)}"`,
        'Cache-Control': 'no-store',
      });
      return res.end(pdf);
    }

    /**
     * De brief is verstuurd.
     *
     * Hier gebeurt in één keer wat de behandelaar anders op drie plekken moest
     * doen: de datum vastleggen, de zaak opnieuw doorrekenen (vanaf nu loopt de
     * hersteltermijn) en de status meeschuiven. Dat laatste ging altijd mis,
     * en een dossier met de verkeerde status komt niet op de werklijst terug.
     */
    if (subpad === '/ingebrekestelling' && req.method === 'POST') {
      const nee = magNietWijzigen(); if (nee) return nee;
      const body = await leesJsonBody(req);
      const datum = String(body.datum || '').trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(datum)) {
        return stuurFout(res, 422, 'Vul de datum in waarop de brief de deur uit ging.');
      }
      const mag = kanIngebrekestelling(aanvraag, organisatiegegevens());
      if (!mag.kan && !body.tochDoorgaan) {
        return stuurJson(res, 422, { fout: mag.reden, ontbreekt: mag.ontbreekt });
      }
      const nieuweInvoer = {
        ...aanvraag.invoer,
        ingebrekeGesteld: true,
        ingebrekestellingDatum: datum,
        ingebrekestellingDoorOns: true,
      };
      const bijgewerkt = await store.werkDossierBij(aanvraag.id, {
        invoer: nieuweInvoer,
        rapport: berekenDwangsom(nieuweInvoer),
        status: 'ingebrekestelling-verstuurd',
        door: ik.naam || ik.email,
        toelichting: `Ingebrekestelling verstuurd op ${datum}.`,
      });
      /*
       * De aanvrager hoort dit meteen te weten en niet pas bij de ronde van
       * morgenochtend. Dit ging mis omdat de statuslijst het wél deed en deze
       * knop niet, terwijl dit juist de knop is die een behandelaar gebruikt -
       * wie de status met de hand omzette kreeg dus een ander resultaat dan wie
       * de bedoelde weg nam.
       */
      meldAanKlant(bijgewerkt, req);
      return stuurJson(res, 200, {
        aanvraag: zonderBestandsinhoud(bijgewerkt),
        eisen: bepaalDossiereisen(bijgewerkt),
      });
    }

    if (subpad === '/stukken' && req.method === 'POST') {
      const nee = magNietWijzigen(); if (nee) return nee;
      const body = await leesJsonBody(req);
      const ingestuurd = (body && typeof body.stukken === 'object' && body.stukken) || {};
      const toegestaan = new Set(bepaalDossiereisen(aanvraag).stukken.map((stuk) => stuk.id));
      const stukken = Object.fromEntries(
        Object.entries(ingestuurd).filter(([id]) => toegestaan.has(id)).map(([id, aan]) => [id, Boolean(aan)]),
      );
      return stuurJson(res, 200, { aanvraag: zonderBestandsinhoud(await store.werkStukkenBij(aanvraag.id, stukken, ik.naam || ik.email)) });
    }

    if (subpad === '/bijwerken' && req.method === 'POST') {
      const nee = magNietWijzigen(); if (nee) return nee;
      const body = await leesJsonBody(req);
      const { contact, invoer, fouten, gewijzigd } = valideerBijwerking(aanvraag, body);
      if (Object.keys(fouten).length > 0) {
        return stuurJson(res, 422, { fout: 'Deze gegevens kloppen niet.', velden: fouten });
      }
      const nieuweInvoer = { ...aanvraag.invoer, ...invoer };
      const rapport = berekenDwangsom(nieuweInvoer);

      /*
       * Een dossier dat nog op 'Nieuw' staat en nu voor het eerst een
       * berekening krijgt, is in behandeling - iemand is er immers net mee
       * bezig geweest. Dat met de hand bijzetten werd altijd vergeten, en een
       * dossier met de verkeerde status komt niet op de werklijst terug.
       */
      const gaatLopen = aanvraag.status === 'nieuw' && !aanvraag.rapport && Boolean(rapport.uitkomst);

      const bijgewerkt = await store.werkDossierBij(aanvraag.id, {
        contact,
        invoer: nieuweInvoer,
        rapport,
        status: gaatLopen ? 'in-behandeling' : null,
        door: ik.naam || ik.email,
        toelichting: typeof body.toelichting === 'string' ? body.toelichting.slice(0, 300) : '',
        gewijzigd,
      });
      return stuurJson(res, 200, { aanvraag: zonderBestandsinhoud(bijgewerkt), eisen: bepaalDossiereisen(bijgewerkt) });
    }

    if (subpad === '/afhandeling' && req.method === 'POST') {
      const nee = magNietWijzigen(); if (nee) return nee;
      const body = await leesJsonBody(req);
      const bedrag = Number(body.bedragToegekend);
      const afhandeling = {
        bedragToegekend: Number.isFinite(bedrag) && bedrag >= 0 ? Math.round(bedrag * 100) / 100 : null,
        beschikkingOp: parseDatum(body.beschikkingOp) ? String(body.beschikkingOp) : '',
        uitbetaaldOp: parseDatum(body.uitbetaaldOp) ? String(body.uitbetaaldOp) : '',
        toelichting: typeof body.toelichting === 'string' ? body.toelichting.trim().slice(0, 1000) : '',
        status: isGeldigeStatus(body.status) ? body.status : null,
      };
      const afgehandeld = await store.legAfhandelingVast(aanvraag.id, afhandeling, ik.naam || ik.email);
      meldAanKlant(afgehandeld, req);
      return stuurJson(res, 200, { aanvraag: zonderBestandsinhoud(afgehandeld) });
    }

    if (subpad === '/herbereken' && req.method === 'POST') {
      const nee = magNietWijzigen(); if (nee) return nee;
      const body = await leesJsonBody(req);
      // Zonder peildatum: die hoort nergens in een dossier te belanden. Stond
      // hij er wel in, dan rekent dit dossier voortaan met de dag van toen en
      // schuift het nooit meer mee met de kalender.
      const { peildatum: ruwePeildatum, ...gevraagd } = body.invoer || {};
      const invoer = { ...aanvraag.invoer, ...gevraagd };
      delete invoer.peildatum;
      const bijgewerkt = await store.werkRapportBij(aanvraag.id, {
        invoer,
        rapport: berekenDwangsom(invoer),
        door: ik.naam || ik.email,
        toelichting: body.toelichting || 'Berekening opnieuw uitgevoerd.',
      });
      return stuurJson(res, 200, { aanvraag: zonderBestandsinhoud(bijgewerkt) });
    }

    const bestandId = /^\/bestanden\/([A-Za-z0-9-]+)$/.exec(subpad || '');
    if (bestandId && req.method === 'GET') {
      const bestand = await store.vindBestand(aanvraag.id, bestandId[1]);
      if (!bestand) return stuurFout(res, 404, 'Onbekend bestand.');
      return stuurBestandInhoud(res, bestand);
    }

    /**
     * Onze eigen brieven om te downloaden.
     *
     * De ingebrekestelling komt uit dezelfde bron als de knop bij stap 3. Er
     * waren er ooit twee, en welke je kreeg hing af van welke knop je aanklikte;
     * dat is precies hoe een brief de deur uit gaat die niet compleet is.
     */
    if (subpad === '/brief' && req.method === 'GET') {
      const soort = url.searchParams.get('soort') === 'claim' ? 'claim' : 'ingebrekestelling';
      if (soort === 'ingebrekestelling') {
        const pdf = ingebrekestellingPdf(aanvraag, organisatiegegevens());
        res.writeHead(200, {
          'Content-Type': 'application/pdf',
          'Content-Length': pdf.length,
          'Content-Disposition':
            `attachment; filename="${ingebrekestellingBestandsnaam(aanvraag.referentie)}"`,
          'Cache-Control': 'no-store',
        });
        return res.end(pdf);
      }
      const tekst = claimBrief({
        invoer: aanvraag.invoer, contact: aanvraag.contact, rapport: aanvraag.rapport,
      });
      return stuurTekst(res, 200, tekst, {
        'Content-Disposition': `attachment; filename="${briefBestandsnaam(soort, aanvraag.referentie)}"`,
      });
    }

    // Dezelfde brief, maar dan blijvend in het dossier. Een brief die alleen
    // in de map Downloads van een behandelaar staat, is voor het dossier niet
    // verstuurd.
    if (subpad === '/brief' && req.method === 'POST') {
      const nee = magNietWijzigen(); if (nee) return nee;
      const body = await leesJsonBody(req);
      const soort = body.soort === 'claim' ? 'claim' : 'ingebrekestelling';
      const claim = soort === 'claim';
      const inhoud = claim
        ? Buffer.from(claimBrief({
          invoer: aanvraag.invoer, contact: aanvraag.contact, rapport: aanvraag.rapport,
        }), 'utf8')
        : ingebrekestellingPdf(aanvraag, organisatiegegevens());
      const bijgewerkt = await store.voegBestandToe(aanvraag.id, {
        stukId: 'correspondentie',
        bestandsnaam: claim
          ? briefBestandsnaam(soort, aanvraag.referentie)
          : ingebrekestellingBestandsnaam(aanvraag.referentie),
        mediaType: claim ? 'text/plain; charset=utf-8' : 'application/pdf',
        data: inhoud.toString('base64'),
        door: ik.naam || ik.email,
        toelichting: soort === 'claim' ? 'Dwangsomclaim, door ons opgesteld' : 'Ingebrekestelling, door ons opgesteld',
      });
      return stuurJson(res, 200, { aanvraag: zonderBestandsinhoud(bijgewerkt) });
    }

    /**
     * Een brief in het dossier hangen en hem meteen laten lezen.
     *
     * Dit was de omslachtigste stap van het hele proces. De aanvrager die via
     * de site binnenkwam liet zijn brief lezen door dezelfde tekstherkenning
     * die hier nooit beschikbaar was; de behandelaar moest de datums met de
     * hand overtikken uit een pdf in een ander venster. Bij een paar dossiers
     * gaat dat; bij honderd is het de reden dat ze blijven liggen.
     *
     * Het bestand gaat hier in één keer het dossier in én door de lezer. Wat
     * eruit komt wordt níét meteen opgeslagen: het gaat terug naar het scherm,
     * zodat de behandelaar ziet wat er gevonden is en zelf op "overnemen"
     * drukt. Een datum die een berekening stuurt, hoort niet buiten iemand om
     * in een dossier te komen.
     */
    if (subpad === '/brief-lezen' && req.method === 'POST') {
      const nee = magNietWijzigen(); if (nee) return nee;
      const limiet = briefBegrenzer.controleer(clientIp(req));
      if (!limiet.toegestaan) {
        return stuurFout(res, 429, 'Te veel brieven achter elkaar. Probeer het zo nog eens.');
      }
      const body = await leesJsonBody(req, MAX_UPLOAD_BYTES);
      const stukId = String(body.stukId || 'termijnbrief');

      const gelezen = await leesBrief(body);
      if (!gelezen.gelukt) {
        return stuurJson(res, 422, { fout: gelezen.reden, soort: gelezen.soort, hint: gelezen.hint });
      }
      const herkenning = herkenBrief(gelezen.tekst);

      // Bewaren doen wij altijd, ook als er niets uit te halen viel: het stuk
      // hoort in het dossier, en een brief die de herkenning niet snapt is
      // juist een reden om hem er met de hand bij te pakken.
      let bijgewerkt = aanvraag;
      if (body.data) {
        // 'termijnbrief' staat hier los bij: dat is precies wat er wordt
        // ingelezen, maar het hoort pas bij de gevraagde stukken zodra het
        // dossier weet dat er een beslisdatum in stond - en dat weet het pas
        // ná deze brief. Zonder deze regel belandt de brief die de hele zaak
        // start in de bak losse post.
        const toegestaan = new Set([
          ...bepaalDossiereisen(aanvraag).stukken.map((stuk) => stuk.id),
          ...LOSSE_BAKKEN,
          'termijnbrief',
        ]);
        bijgewerkt = await store.voegBestandToe(aanvraag.id, {
          stukId: toegestaan.has(stukId) ? stukId : 'correspondentie',
          bestandsnaam: body.bestandsnaam,
          mediaType: body.mediaType,
          data: body.data,
          door: ik.naam || ik.email,
        }) || aanvraag;
      }

      // Wat de brief oplevert, naast wat er al in het dossier staat. Alleen
      // velden die nu leeg zijn worden voorgesteld; wat een mens heeft
      // ingevuld wint van wat een machine leest.
      const uitBrief = naarInvoer(herkenning);
      const voorstel = {};
      for (const [veld, waarde] of Object.entries(uitBrief)) {
        const nu = aanvraag.invoer ? aanvraag.invoer[veld] : undefined;
        const leeg = nu === undefined || nu === null || nu === '' || nu === false;
        if (leeg && waarde !== '' && waarde !== false) voorstel[veld] = waarde;
      }

      // Hetzelfde voor de twee gegevens van de persoon die in een brief staan
      // en die een behandelaar anders overtikt: het kenmerk waarmee de
      // instantie de zaak terugvindt, en de naam als die nog nergens stond.
      const voorstelContact = {};
      const huidigContact = aanvraag.contact || {};
      for (const veld of ['kenmerk', 'naam']) {
        const gevonden = String(herkenning[veld] || '').trim();
        if (gevonden && !String(huidigContact[veld] || '').trim()) voorstelContact[veld] = gevonden;
      }

      return stuurJson(res, 200, {
        aanvraag: zonderBestandsinhoud(bijgewerkt),
        herkenning,
        velden: herkendeVelden(herkenning),
        voorstel,
        voorstelContact,
        // Wat de zaak zou worden als de behandelaar dit overneemt. Zo staat er
        // op het scherm wat het oplevert vóórdat er iets verandert.
        proefrapport: berekenDwangsom({ ...(aanvraag.invoer || {}), ...voorstel }),
        brief: {
          bron: gelezen.bron,
          bestandsnaam: String(body.bestandsnaam || '').slice(0, 120),
          tekens: gelezen.tekst.length,
          tekst: gelezen.tekst.slice(0, 4000),
        },
      });
    }

    // Zelf een stuk aan het dossier toevoegen: een ontvangen brief, een
    // verzendbewijs, een e-mailwisseling.
    if (subpad === '/bestanden' && req.method === 'POST') {
      const nee = magNietWijzigen(); if (nee) return nee;
      const body = await leesJsonBody(req, MAX_UPLOAD_BYTES);
      const data = String(body.data || '');
      if (!data) return stuurFout(res, 400, 'Er is geen bestand meegestuurd.');
      if (data.length > MAX_BESTAND_BASE64) {
        return stuurFout(res, 413, 'Dit bestand is groter dan 3 MB. Stuur een kleinere versie.');
      }
      // De behandelaar mag bij elk stuk van deze zaak iets hangen, plus in de
      // twee losse bakken. Een verzonnen stukId hoort er niet in te komen.
      const toegestaan = new Set([
        ...bepaalDossiereisen(aanvraag).stukken.map((stuk) => stuk.id),
        ...LOSSE_BAKKEN,
      ]);
      const stukId = String(body.stukId || 'correspondentie');
      if (!toegestaan.has(stukId)) return stuurFout(res, 400, 'Dit stuk hoort niet bij deze zaak.');

      const bijgewerkt = await store.voegBestandToe(aanvraag.id, {
        stukId,
        bestandsnaam: body.bestandsnaam,
        mediaType: body.mediaType,
        data,
        door: ik.naam || ik.email,
        toelichting: body.toelichting,
      });
      return stuurJson(res, 200, { aanvraag: zonderBestandsinhoud(bijgewerkt) });
    }

    if (bestandPad && req.method === 'DELETE') {
      const nee = magNietWijzigen(); if (nee) return nee;
      const bijgewerkt = await store.verwijderBestand(aanvraag.id, bestandPad[1], ik.naam || ik.email);
      if (!bijgewerkt) return stuurFout(res, 404, 'Onbekend bestand.');
      return stuurJson(res, 200, { aanvraag: zonderBestandsinhoud(bijgewerkt) });
    }
  }

  return false;
}

/**
 * Statussen waarbij de zaak klaar is. Daar is het bedrag vastgesteld en hoort
 * de teller niet verder te lopen.
 */
const AFGEROND = new Set(['toegekend', 'afgewezen', 'afgesloten']);

/**
 * Het dossier met een berekening van vandaag.
 *
 * Een rapport wordt bewaard zoals het was op de dag dat iemand het liet
 * uitrekenen. Als geschiedenis klopt dat, maar niet als wat er op het scherm
 * staat: "het bestuursorgaan heeft nog tot en met 12 oktober de tijd (7 dagen)"
 * bleef zo staan tot iemand op "Opnieuw doorrekenen" drukte - ook op 13 oktober,
 * toen die termijn allang voorbij was en de volgende stap dus een heel andere
 * was. Een scherm dat gisteren gelijk had, is vandaag gewoon fout.
 *
 * Daarom rekent het scherm opnieuw, met de datum van vandaag. Wat er in de
 * opslag staat blijft onaangeroerd; de dagelijkse ronde werkt dat bij.
 */
function metVerseBerekening(aanvraag) {
  if (!aanvraag || !aanvraag.rapport) return aanvraag;
  if (AFGEROND.has(aanvraag.status)) return aanvraag;
  // Een peildatum die ooit in de invoer terecht is gekomen, zou de zaak voor
  // altijd op die dag vastzetten. Het scherm rekent op vandaag, punt.
  const { peildatum, ...invoer } = aanvraag.invoer || {};
  const rapport = berekenDwangsom(invoer);
  const vervolg = rapport.vervolg || {};
  return {
    ...aanvraag,
    rapport,
    soort: vervolg.soort || aanvraag.soort,
    actiedatum: vervolg.actiedatum || null,
  };
}

function samenvatting(ruw) {
  const a = metVerseBerekening(ruw);
  const b = a.rapport && a.rapport.berekening;
  const vervolg = (a.rapport && a.rapport.vervolg) || {};
  const status = dossierStatus(a);
  return {
    id: a.id,
    referentie: a.referentie,
    soort: a.soort || 'beoordeling',
    soortLabel: labelVoorSoort(a.soort),
    actiedatum: a.actiedatum || null,
    actieLabel: vervolg.actieLabel || '',
    stukkenOntbreken: status.ontbreekt.length,
    dossierCompleet: status.compleet,
    gegevensOntbreken: bepaalDossiereisen(a).gegevens
      .filter((g) => g.verplicht && !String((a.contact || {})[g.id] || '').trim()).length,
    bedragToegekend: a.afhandeling && Number.isFinite(a.afhandeling.bedragToegekend)
      ? a.afhandeling.bedragToegekend : null,
    status: a.status,
    statusLabel: labelVoorStatus(a.status),
    aangemaaktOp: a.aangemaaktOp,
    gewijzigdOp: a.gewijzigdOp,
    naam: a.contact.naam,
    email: a.contact.email,
    woonplaats: a.contact.woonplaats,
    bestuursorgaan: a.invoer.bestuursorgaan,
    organisatienaam: a.invoer.organisatienaam,
    zaaktype: a.rapport && a.rapport.zaaktype ? a.rapport.zaaktype.label : a.invoer.zaaktype,
    uitkomst: a.rapport ? a.rapport.uitkomst : null,
    kop: a.rapport ? a.rapport.kop : '',
    bedrag: b ? b.totaal : 0,
    dagen: b ? b.dagen : 0,
    doorlopend: b ? Boolean(b.doorlopend) : false,
    notities: a.notities.length,
  };
}

function csvVeld(input) {
  const s = input === null || input === undefined ? '' : String(input);
  // Voorkomt formule-injectie bij openen in een spreadsheet.
  const veilig = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return `"${veilig.replace(/"/g, '""')}"`;
}

function naarCsv(aanvragen) {
  const kop = [
    'referentie', 'soort', 'status', 'actiedatum', 'ontvangen op', 'naam', 'e-mail', 'telefoon',
    'woonplaats', 'bestuursorgaan', 'organisatie', 'zaaktype', 'uitkomst', 'dagen', 'bedrag',
    'eerste dwangsomdag', 'einde beslistermijn', 'ingebrekestelling', 'stukken ontbreken',
    'toegekend bedrag', 'beschikking op', 'uitbetaald op',
  ];
  const regels = [kop.map(csvVeld).join(';')];
  for (const a of aanvragen) {
    const b = (a.rapport && a.rapport.berekening) || {};
    regels.push([
      a.referentie,
      labelVoorSoort(a.soort),
      labelVoorStatus(a.status),
      a.actiedatum || '',
      a.aangemaaktOp,
      a.contact.naam,
      a.contact.email,
      a.contact.telefoon,
      a.contact.woonplaats,
      a.invoer.bestuursorgaan,
      a.invoer.organisatienaam,
      a.rapport && a.rapport.zaaktype ? a.rapport.zaaktype.label : a.invoer.zaaktype,
      a.rapport ? a.rapport.uitkomst : '',
      b.dagen || 0,
      (b.totaal || 0).toFixed(2).replace('.', ','),
      b.eersteDag || '',
      a.rapport && a.rapport.beslistermijn ? a.rapport.beslistermijn.einddatum : '',
      a.invoer.ingebrekestellingDatum || '',
      dossierStatus(a).ontbreekt.map((stuk) => stuk.label).join(' | '),
      a.afhandeling && Number.isFinite(a.afhandeling.bedragToegekend)
        ? a.afhandeling.bedragToegekend.toFixed(2).replace('.', ',') : '',
      (a.afhandeling && a.afhandeling.beschikkingOp) || '',
      (a.afhandeling && a.afhandeling.uitbetaaldOp) || '',
    ].map(csvVeld).join(';'));
  }
  return '﻿' + regels.join('\r\n');
}

// ------------------------------------------------------------- afhandeling --

function standaardHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
}

/** Alleen de API. Dit is wat de serverloze functie op Vercel aanroept. */
export async function apiHandler(req, res) {
  await gereed();
  standaardHeaders(res);
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);


  // Optional external scheduler; disabled unless separately configured.
  // Read-only cost import, not a campaign mutation.
  if(url.pathname==='/api/taken/marketing-meta'){
    if(process.env.MARKETING_META_AUTO!=='1'||process.env.MARKETING_INTAKE!=='1'||BEHEER_OPEN||!opslag.duurzaam||!metaConfig())return stuurFout(res,404,'Onbekend API-pad.');
    const geheim=process.env.MARKETING_CRON_SECRET||'';
    const a=Buffer.from(String(req.headers.authorization||'').replace(/^Bearer\s+/i,''));
    const b=Buffer.from(geheim);
    if(!geheim||a.length!==b.length||!timingSafeEqual(a,b))return stuurFout(res,401,'Geen toegang.');
    if(req.method!=='GET'&&req.method!=='POST')return stuurFout(res,405,'Methode niet toegestaan.');
    try{
      const tot=dagVan(new Date(Date.now()-86400000));
      const vanaf=dagVan(new Date(Date.now()-7*86400000));
      return stuurJson(res,200,await importeerMeta(opslag,metaConfig(),{vanaf,tot}));
    }catch{return stuurFout(res,503,'Meta-import niet voltooid; opnieuw proberen.');}
  }

  // Telnyx Coexistence pilot: test contact only, no production ingestion.
  if (url.pathname === '/api/telnyx-whatsapp-webhook') {
    const config=telnyxConfig();
    if(!config||process.env.MARKETING_INTAKE!=='1'||BEHEER_OPEN||!opslag.duurzaam)return stuurFout(res,404,'Onbekend API-pad.');
    if(req.method!=='POST')return stuurFout(res,405,'Methode niet toegestaan.');
    try{
      const stukken=[];let lengte=0;
      if(!req.readableEnded)for await(const stuk of req){
        const b=Buffer.isBuffer(stuk)?stuk:Buffer.from(stuk);
        lengte+=b.length;if(lengte>256*1024)return stuurFout(res,413,'Verzoek is te groot.');
        stukken.push(b);
      }
      const raw=Buffer.concat(stukken);
      if(!raw.length)return stuurFout(res,400,'Ruwe webhookbytes ontbreken.');
      await ontvangTelnyx(opslag,raw,req.headers,config);
      return stuurTekst(res,200,'OK');
    }catch(err){
      const status=[400,403].includes(err.statuscode)?err.statuscode:503;
      return stuurFout(res,status,status===403?'Onbevoegd.':'Webhook kon niet worden verwerkt.');
    }
  }

  // Fail closed on pre-parsed objects: the Meta signature is on exact bytes.
  if (url.pathname === '/api/whatsapp-webhook') {
    const config = whatsappConfig();
    if (!config || process.env.MARKETING_INTAKE !== '1' || BEHEER_OPEN || !opslag.duurzaam) return stuurFout(res,404,'Onbekend API-pad.');
    if (req.method === 'GET') {
      const challenge = verifieerChallenge(url.searchParams,config);
      return challenge ? stuurTekst(res,200,challenge) : stuurFout(res,403,'Onbevoegd.');
    }
    if(req.method!=='POST')return stuurFout(res,405,'Methode niet toegestaan.');
    try{
      const stukken=[];let lengte=0;
      // Try the untouched stream before reading a Vercel body getter.
      if(!req.readableEnded) for await(const stuk of req){
        const b=Buffer.isBuffer(stuk)?stuk:Buffer.from(stuk);
        lengte+=b.length;if(lengte>256*1024)return stuurFout(res,413,'Verzoek is te groot.');
        stukken.push(b);
      }
      const raw=Buffer.concat(stukken);
      if(!raw.length)return stuurFout(res,400,'Ruwe webhookbytes ontbreken.');
      await ontvangWhatsApp(opslag,raw,req.headers['x-hub-signature-256'],config);
      return stuurTekst(res,200,'OK');
    }catch(err){
      const status=[400,403].includes(err.statuscode)?err.statuscode:503;
      return stuurFout(res,status,status===403?'Onbevoegd.':'Webhook kon niet worden verwerkt.');
    }
  }
  if ((await beheerApi(req, res, url)) !== false) return;
  if ((await klantApi(req, res, url)) !== false) return;
  if ((await publiekeApi(req, res, url)) !== false) return;
  stuurFout(res, 404, 'Onbekend API-pad.');
}

/**
 * Let op: op Vercel gaat het bestandssysteem vóór deze functie. Een pagina
 * die hier een andere kant op wordt gestuurd, mag dus géén gelijknamig
 * bestand in public/ hebben - anders serveert het platform dat bestand en
 * komt deze tabel nooit aan bod. Daarom heet de klassieke wizard
 * aanvraag-klassiek.html: /aanvraag zelf heeft geen eigen bestand en wordt
 * altijd hier beslist.
 */
const PAGINAS = {
  '/': 'index.html',
  '/start': 'start.html',
  '/aanvraag': FUNNEL === 'klassiek' ? 'aanvraag-klassiek.html' : 'start.html',
  '/aanvraag-nieuw': 'start.html',
  '/aanvraag-klassiek': 'aanvraag-klassiek.html',
  '/beheer': 'beheer.html',
  '/cijfers': 'cijfers.html',
  '/marketing': 'marketing.html',
  '/briefcheck': 'briefcheck.html',
  // Zelfcontrole van de keten. Bewust zonder login bereikbaar: hij is juist
  // bedoeld voor het moment waarop de rest het niet doet.
  '/diagnose': 'diagnose.html',
  // Het aanmeldformulier achter een link uit een gesprek. De link zelf is het
  // slot; de pagina eromheen is gewoon een bestand.
  '/aanmelden': 'aanmelden.html',
  '/mijn': 'mijn.html',
  '/hoe-werkt-het': 'hoe-werkt-het.html',
  '/contact': 'contact.html',
  '/privacy': 'privacy.html',
  '/voorwaarden': 'voorwaarden.html',
  // Elke advertentie-ingang is een echt bestand, gemaakt door
  // scripts/maak-paginas.mjs. Hier alleen het pad zonder .html erbij, zodat
  // lokaal hetzelfde werkt als cleanUrls op Vercel.
  ...Object.fromEntries(campagnePaden().map((pad) => [pad, `${pad.slice(1)}.html`])),
  // De losse advertentielanding. Staat bewust niet in campagnes.js: die
  // ingangen horen bij de site, deze pagina staat ernaast.
  [CAMPAGNE_PAD]: `${CAMPAGNE_PAD.slice(1)}.html`,
  // De kennispagina's, uit dezelfde lijst die ze ook schrijft.
  ...Object.fromEntries(kennispaginas().map(({ pad, bestand }) => [pad, bestand])),
};

/** API plus statische bestanden: de complete applicatie op één poort. */
async function verwerk(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (url.pathname.startsWith('/api/')) return apiHandler(req, res);

  standaardHeaders(res);
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return stuurFout(res, 405, 'Methode niet toegestaan.');
  }

  // De gedeelde modules staan in public/shared/, zodat de browser ze net als
  // elk ander bestand ophaalt en er geen bouwstap nodig is om ze te kopieren.
  const pagina = PAGINAS[url.pathname.replace(/\/+$/, '') || '/'];
  if (pagina && await serveerBestand(res, PUBLIEK, pagina)) return;
  if (await serveerBestand(res, PUBLIEK, url.pathname)) return;

  // Eén foutpagina voor lokaal en live. Op Vercel pakt de statische hosting
  // public/404.html vanzelf voor een adres dat niet bestaat; hier doen we
  // hetzelfde, zodat wat je lokaal ziet ook is wat een bezoeker krijgt. Op die
  // pagina staat een telplaatje: een advertentie die naar een verkeerd adres
  // wijst is anders volledig onzichtbaar, want dan zie je alleen dat er
  // niemand kwam.
  if (await serveerBestand(res, PUBLIEK, '404.html', { statuscode: 404 })) return;
  res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end('<!doctype html><meta charset="utf-8"><title>Niet gevonden</title>'
    + '<p style="font:16px system-ui;padding:2rem">Deze pagina bestaat niet. <a href="/">Terug naar de startpagina</a>.</p>');
}

export function foutAfhandeling(err, req, res) {
  const code = err.statuscode || 500;
  if (code >= 500) console.error('[server]', err);
  if (!res.headersSent) stuurFout(res, code, err.statuscode ? err.message : 'Er ging iets mis op de server.');
  else res.end();
}

const server = http.createServer((req, res) => {
  verwerk(req, res).catch((err) => foutAfhandeling(err, req, res));
});

export async function start(poort = POORT) {
  await gereed();
  await new Promise((resolve) => server.listen(poort, resolve));
  const { port } = server.address();
  console.log(`\n  nubeslist.nl draait op http://localhost:${port}`);
  console.log(`  Beheeromgeving:        http://localhost:${port}/beheer`);
  console.log(`  Opslag:                ${opslag.omschrijving}`);
  console.log(`  Funnel op /aanvraag:   ${FUNNEL} (klassieke wizard: /aanvraag-klassiek)`);
  if (!opslag.duurzaam) {
    console.log('  LET OP: aanvragen worden niet duurzaam bewaard. Stel KV_REST_API_URL en');
    console.log('          KV_REST_API_TOKEN in, of draai op een server met een eigen schijf.');
  }
  console.log(`  Klantportaal:          http://localhost:${port}/mijn`);
  if (BEHEER_OPEN) {
    console.log('  LET OP: BEHEER_OPEN=1, de beheeromgeving is zonder inloggen bereikbaar.');
  } else if (await gebruikers.isLeeg()) {
    console.log('  Nog geen medewerkers: open /beheer om de eerste beheerder aan te maken.');
  }
  if (sessiegeheimOntbreekt) {
    console.log('  LET OP: geen SESSIE_GEHEIM ingesteld; iedereen wordt bij een herstart uitgelogd.');
  }
  console.log('');
  return server;
}

export { server, store, opslag, verwerk, PAGINAS, FUNNEL };

/**
 * Default export voor platforms die deze module zelf laden en er de
 * applicatie uit halen, zoals Vercel. Die verwachten "een functie of een
 * server"; zonder default export weigert de runtime de module met
 * "Invalid export found in module ... The default export must be a function
 * or server" en faalt elk verzoek, ook dat naar de startpagina.
 *
 * De handler doet hetzelfde als de lokale server: pagina's en API via
 * dezelfde router.
 */
export default async function handler(req, res) {
  try {
    await verwerk(req, res);
  } catch (err) {
    foutAfhandeling(err, req, res);
  }
}

if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  start().catch((err) => {
    console.error('Starten mislukt:', err);
    process.exit(1);
  });
}

