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
