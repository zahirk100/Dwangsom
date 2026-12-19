# Marketing & Intake — ontwikkelversie

Standaard uitgeschakeld. Uitsluitend in een geïsoleerde testomgeving met duurzame opslag en een volwaardige medewerkerssessie (geen BEHEER_OPEN): MARKETING_INTAKE=1. Ga naar /marketing. De bestaande Cijfers-module en dossierworkflow blijven staan.

## Werkend
- Handmatige intake per kanaal, numeriek advertentie-ID, procedure en mijlpalen.
- Menselijke registratie van geschiktheid, aanmelding en daadwerkelijke indiening; redenen om af te sluiten.
- Gewone eenmalige aanmeldlink aanmaken via bestaande functie na geschiktheid. Link wordt eenmaal getoond, niet automatisch verzonden. Gebruik is nog niet automatisch gekoppeld aan mijlpalen. Vooraanmelding vereist aanvullende zaakgegevens.
- Dagkosten EUR per bron/ad/datum; invoer overschrijft dezelfde dag. Cohortuitkomsten tot nu, voorlopige CPA per advertentie. Kosten kunnen onvolledig zijn; ontbrekende bedragen zijn geen nul. Geen causale vergelijking.
- Geteste helpers voor bronmetadata en handtekening van toekomstige WhatsApp-webhook. Nog geen actief endpoint, API-verkeer of intakebot.

## Vóór productie
- Controleer productiebranch en preview-isolatie: geen productie-Redis voor development.
- Leg bewaartermijn, verwijder- en correctieproces, grondslag en rollen vast. Pseudoniemen zijn persoonsgegevens. Beoordeel multi-user updates (geen transacties in deze MVP) en herstel bij onderbroken linkaanmaak.
- Verifieer account-ID's, volledige dagkosten in EUR en tijdzone. Voeg geauthenticeerde importjob en een expliciete volledigheidscontrole toe.
- Verifieer WhatsApp Coexistence en configureer webhook met handtekeningcontrole op ruwe bytes, eigen nummer-ID, duurzame deduplicatie en menselijke overdracht. Eén pseudoniem per afzender is nog geen afzonderlijk dossier; bepaal afbakening herhaalde gesprekken.
- Intakecopy, veilige briefupload, privacytoets en automatische aanmeldstatuskoppeling moeten nog worden uitgewerkt. Test met fictieve berichten; geen automatische juridische beoordeling.
- Nooit medische/financiële gegevens, chatinhoud of dossieruitkomsten aan advertentieplatformen terugsturen.
- npm test. Geen campagneaanpassing of automatische verzending vanuit deze versie.


## Tweede ontwikkelversie
- Read-only Meta Marketing API import per advertentie en dag, alleen voor een expliciete campagne-allowlist. De ChatGPT/Supermetrics-verbinding is niet de servercredential. Stel in een aparte Vercel Preview-omgeving in: MARKETING_META_ACCOUNT_ID, MARKETING_META_GRAPH_VERSION (ondersteunde versie), MARKETING_META_CAMPAIGNS (komma-gescheiden ID's), MARKETING_META_ADS_TOKEN (ads_read, secret). Geen token in code, logs of chat. Beheerder kiest maximaal 31 volledige dagen en klikt op import. Gebruik accounttijdzone die overeenkomt met Europe/Amsterdam; controleer dit vooraf. Importeer alleen volledige EUR-campagnegegevens; ontbrekende nulrijen worden niet verzonnen, vergelijk totalen met Ads Manager. Geen automatische scheduler of campagnewijzigingen.
- Persoonlijke aanmeldlink krijgt interne marketingIntakeId; bij daadwerkelijke aanmelding wordt aangemeld geregistreerd en via dossiermetadata gereconcilieerd. 'Ingediend' volgt alleen uit expliciet geregistreerde status ingebrekestelling verstuurd/dwangsom geclaimd (of handmatige bevestiging), niet uit ondertekening. Statusregistratie is geen onafhankelijk juridisch bewijs. Geen financiële of medische gegevens aan Meta terug.
- Ontvangstendpoint /api/whatsapp-webhook is uitgeschakeld. Pas testen met fictieve berichten nadat provider gekozen is. Direct-Meta payload vereist MARKETING_WHATSAPP_WEBHOOK=1, WHATSAPP_PHONE_ID, WHATSAPP_APP_SECRET, WHATSAPP_VERIFY_TOKEN en afzonderlijke WHATSAPP_PSEUDONYM_KEY (minstens 32 tekens). Signatuur op onbewerkte bytes vereist; Vercel raw-body gedrag moet nog worden geverifieerd. Provider kan afwijkende authenticatie vereisen. Eén contact-pseudoniem per nummer, geen automatische splitsing in dossiers; eerste bron blijft vast. Geen uitgaande berichten, geen chattekst opgeslagen.
- Intakeprotocol is een interactieve simulatie met expliciete keuzes, korte vragen, veilige upload en menselijke beoordeling; geen LLM of berichtverzending. Voor productie: goedgekeurde beveiligde uploadlink voor brief, provider-adapter, opt-out/handoff, rate limits, privacy/retentiebeleid, idempotentie voor meerdere zaken en volledige end-to-end tests.
- Preview moet eigen duurzame database en beheerlogin hebben. Geen echte cliëntgegevens. Alleen servervariabelen gebruiken; geen secrets in repository.

Medewerkers kunnen het vaste protocol per intake doorlopen: gekozen procedure en overdracht worden geregistreerd. De getoonde suggesties zijn niet verzonden; brief ontvangen/opgevraagd en juridische geschiktheid vereisen afzonderlijke bevestiging. De AI/LLM-laag volgt pas met expliciet toegestane gegevensverwerking en tests.

Optionele schedulerroute /api/taken/marketing-meta: MARKETING_META_AUTO=1 en afzonderlijk MARKETING_CRON_SECRET vereist. Haalt de laatste zeven volledige dagen op om late aanpassingen te verwerken. Er is bewust geen Vercel-cron toegevoegd; plan de route pas na bevestiging van preview, account en productieconfiguratie. Een lokale HTTP-test met een tijdelijke database, echte beheerlogin en TOTP, intake, aanmeldlink en ondertekende webhook slaagt. Deze test simuleert geen provider- of Vercel-netwerkverkeer.


## Derde ontwikkelversie: Telnyx testpilot
- Telnyx Coexistence is aangekondigd op 7 oktober 2026: https://telnyx.com/release-notes/whatsapp-coexistence. Pay-as-you-go: https://telnyx.com/pricing/whatsapp.
- Vooraf: DPA, verwerking van mogelijk gezondheidsgegevens, dataregio, subverwerkers, retentie en advertentie-referral schriftelijk met provider toetsen. Geen chatgeschiedenis synchroniseren. Gebruik geen bestaande productiegesprekken in preview. De aparte Telnyx AI-dienst is niet nodig en niet ingeschakeld.
- Dashboard /marketing bevat een aparte agent-simulatie. Test uitsluitend fictieve teksten. Geen LLM, geen juridisch oordeel en geen verzending of opslag uit de simulatie. De flow vraagt naar procedure en brief, herkent expliciete menu-antwoorden, stuurt bij onzekerheid door naar medewerker en stopt bij afmelding. Een bezwaar is niet automatisch medisch; geen dossier wordt automatisch geschikt verklaard.
- Telnyx testendpoint POST /api/telnyx-whatsapp-webhook. Alleen MARKETING_INTAKE=1, duurzame opslag, beveiligd beheer, MARKETING_TELNYX_WEBHOOK=1, TELNYX_WHATSAPP_NUMBER (E.164), TELNYX_TEST_RECIPIENT (eigen apart testcontact, niet een nieuw zakelijk nummer), TELNYX_WEBHOOK_PUBLIC_KEY (base64 Ed25519 raw key) en WHATSAPP_PSEUDONYM_KEY (minstens 32 tekens). Secrets alleen in eigen previewomgeving, nooit in GitHub of chat. Testontvanger verplicht, andere contacten worden genegeerd. Teststatus en event-hashes in aparte collecties, geen raw chat, telefoonnummer of productie-funnelregistratie.
- Handtekening op timestamp|exacte raw bytes, maximaal 5 minuten afwijking. Telnyx callbackvorm gebaseerd op https://developers.telnyx.com/docs/messaging/whatsapp/quickstart; echte callbackvorm, echo en CTWA referral nog valideren. Geen bron als Meta labelen zonder geverifieerde ad-ID. 
- Optionele testverzending uitsluitend naar TELNYX_TEST_RECIPIENT met MARKETING_TELNYX_TEST_SEND=1 en TELNYX_API_KEY, nooit op Vercel/serverless (bewust geblokkeerd totdat een atomaire claim/durable outbox bestaat). Geen retry bij onzekere uitkomst. API-acceptatie is niet bewijs van bezorging. Echo pauzeert testgesprek indien webhook het gedocumenteerde berichtschema volgt.
- Voor productie nog nodig: aparte preview met fictieve db, echte signature/raw-body en echo testen, CTWA-ad-ID koppeling verifiëren, beveiligd brief-only uploadpad met retentie en toegangscontrole, atomaire deduplicatie/outbox en betrouwbare menselijke overname, gegevensverwerking goedkeuren, productiemigratie en end-to-end acceptatie. Geen automatische live verzending of wijziging van campagnes. Geen bestaande WhatsApp registratie verwijderen.
