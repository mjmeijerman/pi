# context-budget

Owner: Mark Meijerman (`mjmeijerman`)
Review: 2027-06-23 — half-yearly, of eerder wanneer de contextbudget-instellingen of
`bin/context-audit baseline` wijzigen.

**Wat dit bestand is.** De blijvende Nederlandse projectbeslissing over het contextbudget van de
Boss en workers: welke grenzen vaststaan, wat als eerste gemeten wordt, en in welke kleine PRs de
30 goedgekeurde eisen landen (Radar blips 29 Harness quality evaluation en 26 Context profiling).
Een wijziging hierin is een delta in `specs/changes/`; de tekst hier is de basislijn. De eerste PR
levert alleen deze spec plus de meet-CLI
(`bin/context-audit baseline`, `scripts/context-baseline.test.mjs`); er verandert niets aan runtime,
sessies, live logs, credentials of instellingen.

## Status: metingen versus hypotheses

### Metingen (aangeleverd in de opdracht; hard bewijs)

- Een query van **238 tekens** liet de totale usage stijgen van **12.748 naar 32.107 tokens**.
- De eerste tool-output in dat spoor was **46.593 tekens**.
- **Vier compactions in 37 seconden** met een **identieke samenvatting van 93.895 tekens**.

Deze cijfers zijn de bestaande meting uit de opdracht. De CLI in deze PR is de herbruikbare manier
om ze op expliciet aangewezen sessie-JSONL opnieuw en offline te meten; deze PR claimt geen
ingebruikname op live sessies.

### Hypotheses (nog te toetsen, geen belofte)

- Instructies dedupliceren, alleen relevante skills laden en tool-output begrenzen verlaagt
  input-, cache- en outputtokens meetbaar op dezelfde taken.
- Het Boss-budget van 6k instructies/tools + 4k duurzame geheugen + 4k observaties + 6k recent +
  12k headroom past binnen een 32k-trigger; na compaction blijft de context <=20k.
- Compaction op 32k (en later 40k-canary) houdt kwaliteit en taakuitkomst gelijk aan 120k, gemeten
  op dezelfde taken (kwaliteit en kosten).
- Lokale SQLite FTS5-indexen met incrementele updates en verificatie per component maken maanden-
  tot 5-jaars simulaties en recalltests praktisch uitvoerbaar.
- Kosten per Boss/worker/project zijn los te rapporteren van een abonnementsquotum; logged USD en
  schattingen blijven daarbij gescheiden.

### Vorige beslissing

`specs/archive/` bestaat niet in deze checkout; er is voor dit gebied geen eerdere spec in de
repository. De nieuwste gearchiveerde spawn-spec in de space,
`state/spaces/harness/specs/archive/memory-budget.spawn.md`, zette de OM-drempels op 40000/6000/
12000. Die is niet in deze PR gewijzigd.

## Vaste grenzen (niet-onderhandelbaar)

- Bestaande Boss-chats en hun ID's blijven voor altijd bestaan: **geen rotatie, geen definitieve
  verwijdering**. Projectworkflows worden ontzien; archiveren gebeurt naast de originelen en een
  herstelpad blijft bestaan.
- **Boss**: Astra medium op **OpenAI OAuth, alleen OAuth** (afstemmen met de worker/PR van
  `boss-oauth-only`; geen extra provider of facturatiepad).
- **Workers**: DeepSeek Flash, **64k** standaard en **120k** voor complexe taken.
  **OM**: apart, **alleen DeepSeek Flash**; **geen betaalde fallback**.
- **Boss-doelbudget**: 6k instructies/tools + 4k duurzaam geheugen + 4k observaties + 6k recent +
  12k headroom = **32k**. De 32k-trigger is **geen harde limiet**; na compaction geldt **<=20k**.
- **Volgorde van drempels**: houd **120k** tot dezelfde-takenmeting (eis 29) geen regressie laat
  zien; dan **canary 40k**, daarna **32k**. Bij problemen is er automatische terugval naar **40k**
  (eis 30).
- **Bewaar de huidige 120k/20k/40k-waarden en de vuile live settings** in deze PR. Deze PR schrijft
  geen settings, sessies, live logs of credentials en doet geen netwerk- of modelaanroepen.

## Meet-CLI: aanroep en grenzen (deze PR)

Aanroep:

```sh
bin/context-audit baseline [--json] [--help] <pad/naar/sessie.jsonl> [nog-een.jsonl ...]
```

- Leest **alleen** de expliciet opgegeven Pi-sessie-JSONL-bestanden; scant nooit mappen of
  `~/.pi/agent/sessions`, en zonder paden is het gebruik een fout (exit 2).
- **Offline en read-only**: streamt regel voor regel, schrijft niets, gebruikt geen netwerk,
  model, clock-afhankelijke schatting of subproces.
- **Alleen metadata-uitvoer**: aantallen, tekengtes, duur, toolnamen en token-/kostensommen.
  Berichttekst, samenvattingstekst, tool-output, argumentwaarden en credentials komen nooit in
  stdout, stderr of JSON.
- **Tokens**: echte `usage`-velden (assistant `message.usage`, `toolResult.message.usage`,
  `usage`-entries, `compaction.usage`, `branch_summary.usage`). Componenten zijn `input`, `cacheRead`,
  `cacheWrite`, `output`; `total` is `totalTokens` indien aanwezig, anders de som van de vier.
  Elke entry telt eenmaal; dubbele entry-id's worden overgeslagen; `reasoning` en `cacheWrite1h`
  worden niet dubbel geteld (ze zijn al deel van `output` respectievelijk `cacheWrite`).
- **Kosten**: alleen **gelogde USD** uit `usage.cost` (eerst `cost.total`, anders de som van de
  cost-onderdelen). Ontbrekende of ongeldige kosten tellen in `missing`/`unknown`; de CLI berekent
  **geen schatting** en gebruikt geen prijstabel of abonnementsquotum.
- **Toolgroottes**: tekens van `toolResult`-content (`text` en `image` apart), het eerste en grootste
  resultaat, en argumenttekens van `toolCall`s per toolnaam. `bashExecution`-output is geen
  `toolResult` en telt daar niet mee.
- **Compactions**: aantal en tekengtes; gelijke samenvattingen worden via SHA-256 gegroepeerd en
  verschijnen alleen als herhaling (aantal, tekengte, tijdsbereik in seconden). De summary-tekst
  wordt niet uitgevoerd. `tokensBefore` is door Pi geschat en wordt apart als `reported` geteld,
  nooit bij echte tokens opgeteld. De contextgrootte na een compactie (`compactions.contextAfter`)
  is de promptgrootte (`input + cacheRead + cacheWrite`) van de eerste usage-entry erna, met
  `samples`, gemiddelde, maximum en laatste waarde; zonder volgende usage telt het in `missing`.
- **Cachegebruik**: `cache.readTokens`, `cache.writeTokens`, `cache.promptTokens` en de aandelen
  `cache.readShare`/`cache.writeShare` van de prompttokens; cache blijft gescheiden van nieuwe input.
- **Opnieuw ophalen**: `retrieval.toolCalls`, `retrieval.duplicateCalls` en
  `retrieval.reRetrievedAfterCompaction` tellen toolcalls met dezelfde toolnaam en SHA-256 van de
  argumenten, en herhalingen na een compactie van een vóór die compactie al gebruikte signature;
  alleen aantallen en hashes, nooit argumenttekst.
- **Kosten en calls per geslaagde taak**: `context-audit compare` en `context-audit trial control`
  rapporteren per arm `perSuccessfulTask` (taken met kwaliteit 1.0): gelogde USD en toolcalls per
  taak, plus cache, context na compactie en opnieuw ophalen.
- **Robuustheid**: ongeldige JSON-regels en niet-object-records worden geteld en overgeslagen;
  ontbrekende velden leveren nullen plus een `missing`-teller, nooit `NaN` of een crash. Kapotte
  bestanden falen met een benoemde fout, niet met een half rapport.
- **Grenzen**: dit is een meetinstrument voor Pi-sessie-JSONL, geen kwaliteitsmeting en geen bewijs
  van besparing. Het leest geen projectcode, geen live logs en geen archieven; een sessiebestand
  moet binnen één regel parseerbaar JSON zijn (zoals Pi het schrijft). Herhaalde regels zonder `id`
  kunnen niet worden gededupliceerd; de CLI telt ze en zegt dat in `missing`.

## 30 eisen, elk gemapt naar kleine PRs

PR-plan (klein en los landbaar): **PR-0** is deze PR (spec + meet-CLI + tests). Daarna **PR-1a**,
**PR-1b**, **PR-2a**, **PR-3a**, **PR-3b**, **PR-4a**, **PR-5a**, **PR-6a**, **PR-6b**. Elke eis
hieronder noemt zijn PR, afhankelijkheid, concreet acceptatiecriterium en risico/fallback/rollback.

| # | Eis | PR | Afhankelijk van | Concreet acceptatiecriterium | Risico → fallback → rollback |
| --- | --- | --- | --- | --- | --- |
| 1 | Instructies dedupliceren | PR-1a | PR-0 | Eén bron per instructieregel; promptgrootte gemeten met CLI/usage daalt; geen dubbele richtlijn in dezelfde prompt. | Dubbele of ontbrekende regel → wijziging niet mergen; rollback: revert PR-1a, oude promptbestanden blijven. |
| 2 | Alleen relevante skills laden | PR-1a | PR-0 | Een sessie laadt alleen skills die de taak noemt of nodig heeft; gelijke taak zonder skills verliest geen vereiste instructie. | Verkeerde skill verborgen → allowlist/flag; rollback: revert PR-1a, alle skills weer laden. |
| 3 | Tool-output begrenzen | PR-1b | PR-0 | Grote `toolResult`s worden afgekapt met expliciete melding; acceptatietest bewijst een bovengrens en een volledig bewaard bestandspad. | Informatieverlies → ruimere grens of bewaar volledige output in bestand; rollback: revert PR-1b. |
| 4 | Gerichte reads | PR-1b | PR-0, eis 3 | Geen hele-bestand-reads zonder offset/limiet in tests; gemeten tooltekens dalen op de vaste taakset. | Verkeerd bestand gelezen → foutmelding met pad; rollback: revert PR-1b. |
| 5 | Deterministische CI/statusscripts | PR-1a | PR-0 | Status/CI leest geen handmatige schatting; scripts zijn offline en geven steeds dezelfde uitvoer op dezelfde invoer. | Script faalt op afwezig hulpmiddel → benoemde skip met reden; rollback: revert PR-1a. |
| 6 | Hele geïnjecteerde samenvatting begrenzen (inclusief journey/map) | PR-1b | PR-0, eis 2 | Som van alle geïnjecteerde blokken heeft een gemeten bovengrens; journey/map tellen mee in de budgetteller. | Verlies van context → prioriteren en origineel bewaren; rollback: revert PR-1b, oude injectie terug. |
| 7 | Originelen consolideren en archiveren (afstemmen met `om-memory-cleanup`; 10k-map is niet alleen voldoende) | PR-2a | PR-1a; afstemming met `om-memory-cleanup` | Originelen staan onveranderd in archief; consolidatie is een aparte kopie met verwijzing; 10k-map alleen is aantoonbaar niet genoeg. | Botst met `om-memory-cleanup` → PR's scheiden en opnieuw reviseren; rollback: archief behouden, alleen de nieuwe kopie verwijderen. |
| 8 | Memory-provider vastpinnen | PR-2a | PR-2a (7) | Eén expliciete providerconfiguratie; tests falen bij stilzwijgende providerwissel. | Verkeerde provider → startgebrek met foutmelding; rollback: revert PR-2a, oude providerkeuze terug. |
| 9 | Beslissingen en regels beschermen | PR-2a | PR-1a, 7 | Beslissingen/regels staan buiten compressie en mogen niet worden overschreven; test bewijst behoud na consolidatie. | Beslissing toch geraakt → blokkeer run; rollback: herstel uit archief/versiebeheer. |
| 10 | Verouderde tegenstrijdigheden markeren | PR-2a | PR-2a (7, 9) | Tegenstrijdige regels krijgen een markering met beide bronnen; geen automatische keuze zonder mens. | Valse markering → markering is informatief; rollback: revert PR-2a, markering uit. |
| 11 | Lokale SQLite FTS5 | PR-3a | PR-2a | Index draait lokaal offline met FTS5; test bewijst zoekfunctie en deterministische top-N. | FTS5 ontbreekt → benoemde fout/fallback naar grep; rollback: indexbestand verwijderen, lezen blijft. |
| 12 | Memory en archieven indexeren | PR-3a | PR-3a (11) | Index bevat memory en archieven; dekkingsrapport noemt geïndexeerde en overgeslagen bestanden. | Grootte/vertraging → incrementeel; rollback: index verwijderen en oude zoekweg gebruiken. |
| 13 | Structuur en symbolen | PR-3a | PR-3a (11, 12) | Query's vinden bestand, symbolen en secties; resultaten bevatten pad en regelnummer. | Verkeerde symbolen → alleen naam+pad als bewijs; rollback: revert PR-3a, platte index. |
| 14 | Incrementele updates | PR-3a | PR-3a (12) | Alleen gewijzigde bestanden worden opnieuw geïndexeerd; gelijke invoer geeft gelijke index en snellere delta (met meting). | Gemiste wijziging → volledige herindex als vangnet; rollback: index verwijderen. |
| 15 | Citaties, scope-isolatie en uitsluiting van secrets | PR-3b | PR-3a | Elke opgehaalde herinnering heeft een bronpad; index/uitvoer lekt geen credentials of andermans scope; test met marker. | Lek gevonden → index en output blokkeren; rollback: index verwijderen, oude werkwijze. |
| 16 | Compaction bij 32k | PR-4a | PR-1b, 3, 4, 6, 7, 9; pas na eis 29 | Compaction start op de 32k-trigger (geen harde cap); test meet trigger en behoud van samenvatting. | Te veel verlies → terug naar 40k (eis 30); rollback: drempel terug naar 40k. |
| 17 | Na compaction <=20k | PR-4a | PR-4a (16) | Na elke compaction is de gemeten context <=20k; test over meerdere rondes. | Overschrijding → verdere trim/weigering; rollback: drempel terug, compaction-instellingen herstellen. |
| 18 | Futiele loops detecteren en blokkeren | PR-4a | PR-4a (16) | Herhaalde identieke stappen/compactions worden gedetecteerd en de loop wordt gestopt met melding. | Valse positief → alleen melden, niet blokkeren; rollback: detectie uitzetten per sessie. |
| 19 | Preventieve consolidatie | PR-4a | PR-2a, 7, 14 | Consolidatie gebeurt vóór de drempel op basis van meting; archief blijft compleet; geen stille verwijdering. | Consolidatie verliest detail → origineel leidend; rollback: consolideren stoppen, archief lezen. |
| 20 | Tijdelijke uitbreiding voor complexe taken | PR-4a | PR-4a (16), 8 | Complexe taak krijgt tijdelijk 120k met expliciete begintijd/vervaltijd; daarna terug op 32k/40k-budget. | Blijft hangen → tijdslimiet stuurt terug; rollback: uitbreiding uitzetten en 120k-route behouden. |
| 21 | Tokens per component | PR-5a | PR-0, PR-4a | Rapport toont input, cacheRead, cacheWrite, output en totaal per component; som klopt met CLI-fixtures. | Onbekende component → `unknown`-teller; rollback: alleen totaal tonen. |
| 22 | Cache | PR-5a | PR-5a (21) | Cache-lees/schrijf is zichtbaar en gescheiden van nieuwe input; test controleert geen dubbeltelling met totaal. | Cache onbekend → null + unknown; rollback: cachekolom verbergen. |
| 23 | Kosten per Boss/worker/project, los van abonnementsquotum | PR-5a | PR-5a (21), 22 | Gelogde USD is per rol en project te splitsen; abonnementsquotum staat in een apart veld en wordt nooit als kost opgeteld. | Ontbrekende prijs → unknown, geen schatting; rollback: kostensectie verbergen. |
| 24 | Statusbalk | PR-5a | PR-5a (21–23) | Statusbalk toont actuele contextcomponenten en gelogde kosten zonder inhoud; test controleert aanwezigheid en geen secrets. | Traag/onbetrouwbaar → tekststatus als fallback; rollback: statusbalk verbergen. |
| 25 | Drift-alerts | PR-5a | PR-5a (21–24) | Alert bij overschrijding van een afgesproken componentgrens of plotselinge groei; alert bevat meting en pad, geen inhoud. | Alertruis → drempel verhogen of alert dempen; rollback: alerts uitzetten. |
| 26 | CI-budgetpoorten | PR-6a | PR-0, PR-5a | CI faalt boven het overeengekomen context-/kostenbudget en noemt de meting; offline deterministisch. | Traag/onterecht rood → alleen waarschuwen tot bewijs; rollback: poort uitzetten met reden. |
| 27 | Simuleer maanden tot 5 jaar | PR-6a | PR-3a, PR-4a, PR-6a (26) | Simulatie met vaste fixtures loopt maanden tot 5 jaar door en rapporteert budget, recall en drift zonder echte data te wijzigen. | Onrealistische aannames → resultaat als hypothesis labelen; rollback: simulatie verwijderen, metingen houden. |
| 28 | Recall-tests | PR-6a | PR-3a, 13, 15 | Vaste vragen vinden eerder geleerde feiten/beslissingen terug; elke hit heeft citatie en scope-bewijs. | Gemiste recall → set uitbreiden en gaten benoemen; rollback: recalltest niet als poort gebruiken. |
| 29 | Zelfde taken: kwaliteit en kosten 120/40/32 | PR-6b | PR-0, PR-4a, PR-5a, PR-6a | Vaste taakset draait op 120k, 40k-canary en 32k; kwaliteit en kosten worden vergeleken; alleen bij geen regressie naar 40k, dan 32k. | Regressie → 120k/40k behouden, niet downgraden; rollback: 40k-drempel terug, 120k blijft. |
| 30 | Automatische terugval naar 40k bij problemen | PR-6b | PR-4a, PR-5a, PR-6b (29) | Bij fout/overschrijding schakelt de runtime automatisch naar 40k en meldt dit; test bewijst herstel zonder dataverlies. | Terugval faalt → 120k-veiligheidsstand; rollback: terugval uitzetten en 40k handmatig. |

## Volgorde en afhankelijkheden in één oogopslag

1. **PR-0 (nu)**: deze spec, `bin/context-audit baseline`, `scripts/context-baseline.test.mjs` — alleen
   meten op expliciet opgegeven sessies; geen runtime- of instellingenwijziging.
2. **PR-1a/1b**: eisen 1–6 (instructies, skills, toolcaps, gerichte reads, deterministische scripts,
   begrensde injectie).
3. **PR-2a**: eisen 7–10 (archief/consolidatie met `om-memory-cleanup`, provider pin, bescherming,
   tegenstrijdigheden).
4. **PR-3a/3b**: eisen 11–15 (FTS5-index, symbolen, incrementeel, citaties/scope/secrets).
5. **PR-4a**: eisen 16–20 (32k-trigger, <=20k, loopblokkade, preventieve consolidatie, tijdelijke
   complexe uitbreiding).
6. **PR-5a**: eisen 21–25 (componenttokens, cache, kosten per rol/project versus quotum, statusbalk,
   drift-alerts).
7. **PR-6a/6b**: eisen 26–30 (CI-poorten, simulatie, recalltests, 120/40/32-vergelijking, auto-
   terugval 40k).

Elke PR houdt de vaste grenzen hierboven intact en levert eigen tests plus een meetbare
voor/na-uitkomst via `bin/context-audit baseline` of een latere meting. Een latere PR die
`specs/areas/context-budget.md` wijzigt, doet dat via een delta in `specs/changes/`.
