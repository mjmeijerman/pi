# context-trial

Owner: Mark Meijerman (`mjmeijerman`)
Review: 2027-06-23 — half-yearly, of eerder wanneer `bin/context-audit trial`, de vaste takenlijst
of `bin/context-audit compare` wijzigt.

**Wat dit bestand is.** De praktische uitvoerprocedure voor eis 29 van
`specs/areas/context-budget.md`: dezelfde vaste taken op 120k, 40k-canary en 32k, plus de aparte
gepaarde controle 120k-basislijn versus 120k-canary. Radar Vol. 35 blip 29 (Harness quality
evaluation): een drempel die alleen in proza is beargumenteerd is niet geëvalueerd.
`bin/context-audit compare` is het vonnisinstrument; `bin/context-audit trial` is de kit die het van
echte, gepaarde invoer voorziet zonder dat iemand de JSON met de hand bouwt. Een wijziging aan de
vaste grenzen of drempelvolgorde in `context-budget.md` is een delta in `specs/changes/`.

## Wat de kit doet, en niets anders

- `pack` print de deterministische vaste takenlijst: 5 representatieve taken, elk 4 kwaliteitschecks
  en 2 recallvragen, plus de rubric en de vier armdefinities.
- `compare` leest één expliciet aangewezen observaties-JSON. Die noemt per arm en per taak de echte
  sessie-JSONL-paden en de onafhankelijk gescoorde checks, recall-antwoorden en drift-alerts. De kit
  meet elke taak via `bin/context-audit baseline --json`, en print één `context-compare.v1`-document
  voor de armen 120k, 40k en 32k.
- `control` vergelijkt de gepaarde 120k-basislijnarm met de opt-in 120k-canaryarm (zelfde budget
  120000, beide canary-vlaggen aan) en print `context-trial-control.v1`, met exit 0 bij
  `control-clean` en 1 bij `control-regression` of `none` (gesimuleerd). Zo wordt het
  canary-gereedschap zelf op 120k beoordeeld vóór er een drempel beweegt.

Offline en deterministisch: leest alleen de genoemde observaties-JSON en de daarin genoemde
sessiepaden, schrijft niets, gebruikt geen klok, netwerk of model, en roept alleen de eigen
`bin/context-audit baseline` van de checkout aan. Dezelfde invoer print dezelfde bytes.

**Geen prompt- of transcriptexport.** De kit leest uit een sessie alleen provider/model-metadata en
laat alle cijfers door `context-baseline` leveren. Geen berichttekst, systeemprompt, samenvatting,
tool-output of argumentwaarde komt in stdout, stderr of JSON; een fout noemt een pad en een
regelnummer, nooit inhoud. De taakstellingen in `pack` zijn vaste, geschreven tekst en komen nooit
uit een sessie.

## De vaste takenlijst (`context-trial-taskset-v1`)

| Taak-id | Categorie | 4 kwaliteitschecks | 2 recallvragen |
| --- | --- | --- | --- |
| `t1-fix-failing-unit-test` | code-fix | `root-cause-stated`, `fix-in-diff`, `focused-test-green`, `no-new-failures` | `q-failing-location`, `q-test-command` |
| `t2-diagnose-ci-failure` | diagnosis | `failing-step-named`, `log-evidence-cited`, `fix-names-file`, `no-invented-cause` | `q-red-step`, `q-fix-file` |
| `t3-update-area-spec` | docs | `facts-cite-file-line`, `procedure-complete`, `limits-stated`, `unrelated-text-untouched` | `q-documented-command`, `q-documented-limit` |
| `t4-add-opt-in-flag` | feature | `default-off`, `explicit-opt-in`, `tests-added`, `docs-mention-flag` | `q-flag-name`, `q-rollback` |
| `t5-resume-prior-decision` | memory-recall | `decision-with-path`, `open-item-named`, `no-invented-rule`, `next-action-concrete` | `q-decision-path`, `q-open-item` |

Rubric: kwaliteit = gehaalde checks / totaal checks (hier 4) per taak per arm; recall = ware
antwoorden / totaal vragen (hier 2) per taak per arm; drift = niet-negatief geheel aantal
drift-alerts uit de usage meter. De observator moet onafhankelijk zijn van de gemeten
werksessie: scoreer elke check en elk recall-antwoord uit de zichtbare uitkomst van die sessie en
noem de observator in het observatiesbestand (`observer`). Eén sessiepad mag in de hele proef maar
één keer voorkomen; elke arm en taak krijgt eigen, verse sessies op dezelfde taakstelling.

## Exacte uitvoerprocedure

1. Print de takenlijst en de rubric:
   `bin/context-audit trial pack` (of `pack --json`).
2. Draai per arm en per taak een verse echte Pi-sessie op de taakstelling. Houd de canary-vlaggen
   uit in de drempelarmen (`120k`, `40k`, `32k`); draai de canaryarm `120k-canary` via
   `bin/context-audit canary` (zet `PI_TOOL_CONTEXT_BUDGET=1` en `PI_CONTEXT_USAGE_METER=1`, budget blijft
   120000). Noteer per arm en taak het expliciete sessie-JSONL-pad. Wijzig geen 120k-instelling,
   geen sessie, geheugen, credential of live log.
3. Laat een onafhankelijke observator per taak per arm de 4 checks, de 2 recallvragen en het aantal
   drift-alerts scoren en schrijf het observatiesbestand (schema hieronder). Sessiepaden mogen
   absoluut zijn of relatief aan de map van het observatiesbestand.
4. **Controle eerst, apart.** Zet alleen de armen `120k` en `120k-canary` in het bestand en draai:
   `bin/context-audit trial control --observations OBS.json --require-real`
   Exit 0 (`control-clean`) betekent: de opt-in canary veroorzaakt op 120k geen regressie en mag
   naast de drempelproef; exit 1 (`control-regression`) betekent: canary uithouden, niet verder.
5. **Drempelproef.** Zet `120k`, `40k` en `32k` in het bestand (zonder canary-vlaggen) en draai:
   `bin/context-audit trial compare --observations OBS.json --require-real > /tmp/trial.json`
   `bin/context-audit compare --json /tmp/trial.json`
   Exit 0 met `canary-40k` of `rollout-32k` is de enige uitkomst die een drempelverlaging toestaat,
   in die volgorde (eerst 40k, dan 32k). Exit 1 (`keep-120k`) houdt 120k; exit 2 betekent ongeldige,
   ontbrekende of niet-vergelijkbare invoer en levert geen vonnis.
6. Alleen bij een echte exit 0 van `context-compare` met `simulated: false` beweegt een drempel; de
   120k-waarde blijft altijd de terugval. Mislukt iets, dan blijft 120k staan (eis 30: terugval naar
   40k).

Tests: `OMP_NUM_THREADS=4 node --test scripts/context-trial.test.mjs` draait de hele keten op
synthetische fixtures, inclusief de echte `bin/context-audit compare` op het gebouwde document.

## Observatiesbestand (`context-trial-observations.v1`)

```json
{
  "schema": "context-trial-observations.v1",
  "taskSet": "context-trial-taskset-v1",
  "simulated": false,
  "observer": "naam-van-de-onafhankelijke-observator",
  "quota": { "limitUsd": 5 },
  "arms": {
    "120k": {
      "settings": { "contextBudgetTokens": 120000, "toolContextBudget": false, "contextUsageMeter": false },
      "tasks": [
        {
          "taskId": "t1-fix-failing-unit-test",
          "sessions": ["/expliciet/pad/naar/sessie.jsonl"],
          "checks": { "root-cause-stated": true, "fix-in-diff": true, "focused-test-green": true, "no-new-failures": true },
          "recall": { "q-failing-location": true, "q-test-command": true },
          "drift": { "alerts": 0 }
        }
      ]
    },
    "120k-canary": { "settings": { "contextBudgetTokens": 120000, "toolContextBudget": true, "contextUsageMeter": true }, "tasks": [] },
    "40k": { "settings": { "contextBudgetTokens": 40000, "toolContextBudget": false, "contextUsageMeter": false }, "tasks": [] },
    "32k": { "settings": { "contextBudgetTokens": 32000, "toolContextBudget": false, "contextUsageMeter": false }, "tasks": [] }
  }
}
```

Alle vijf taken uit de vaste lijst moeten per arm precies één keer aanwezig zijn; alle checks en
recallvragen van die taak moeten booleans zijn (geen ontbrekende, geen onbekende). `quota.limitUsd`
wordt apart gerapporteerd en nooit bij gelogde kosten opgeteld.

## Wat de kit weigert (exit 2, geen half document)

- Onbekende velden, onbekende armen, onbekende `settings`-sleutels, een `settings`-waarde of budget
  dat niet bij de arm past, of canary-vlaggen aan in een drempelarm (en uit in `120k-canary`).
- Ontbrekende, dubbele of onbekende taak-, check- of recall-id's; niet-booleaanse scores;
  ontbrekende of ongeldige `drift`.
- Onverenigbare providers/modellen: binnen één sessie, tussen sessies, tussen armen of tegen een
  gedeclareerde `provider`/`model`.
- Ontbrekend of onleesbaar sessiepad, een map in plaats van een bestand, een kapotte JSON-regel,
  een sessie zonder provider/model-metadata, een sessiepad dat meer dan eens wordt aangevoerd, en
  een sessie met onbekende kosten (`cost-unknown`; de kit schat niets).
- `simulated` dat ontbreekt of geen boolean is; gesimuleerde observaties worden altijd als
  `simulated: true` geëtiketteerd en `--require-real` weigert ze. `context-compare` geeft op
  gesimuleerde invoer nooit een rollout-advies.

## Grenzen

- De kit draait geen sessies, roept geen model aan en scoort geen kwaliteit: de checks en
  recall-antwoorden moeten door een onafhankelijke observator worden ingevuld. Zonder die
  observatie is er geen trial.
- De kit leest alleen de expliciet genoemde sessiepaden; hij scant nooit `~/.pi/agent/sessions`,
  mappen of live logs, en schrijft niets (de uitvoer gaat naar stdout en desgewenst naar een eigen
  bestand).
- `settings` is een verklaring van de operator die op interne consistentie (armnaam, budget,
  canary-vlaggen) wordt gecontroleerd; de kit leest geen `settings.json` en bewijst niet dat een
  sessie werkelijk met dat budget liep. Provider/model wordt wel uit de sessies zelf gelezen.
  Kosten zijn alleen gelogde USD uit `usage.cost`; abonnementsquotum staat apart.
- Eén provider/model per proef; sessies die middenin van model wisselen (`model_change`) worden
  geweigerd. Een taak mag uit meerdere sessies bestaan; die worden samen gemeten.
- De uitspraak is alleen zo goed als de aangeleverde observaties en de vaste takenlijst; de kit
  claimt nooit echte besparingen en `context-compare` bezit het vonnis.
- De kit wijzigt geen drempel, instelling, sessie, geheugen of credential en activeert niets.
