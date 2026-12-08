Mission: docs/melden.md staat klaar op branch `docs/melden` (1 commit, 40 regels, byte-identiek aan de twee keer gereviewde tekst op branch `melden`), zodat een mens kan nalezen wanneer Discord wel en niet gaat in plaats van het uit de transcripten te halen.

Review tier: Low — één documentatiebestand, geen code, geen CI, geen secrets.

Test change: geen — er is geen test geraakt; het is één markdownbestand.

Now possible: iemand kan `docs/melden.md` lezen en weten of iets een melding is of alleen een regel in het issue-draadje, zonder de webhook of de scripts te openen.

## Wat nu werkt

- `docs/melden.md` op branch `docs/melden`, commit `474c8d2`, 40 regels.
- Inhoud is woordelijk overgenomen; ik heb niets gecorrigeerd en niets toegevoegd.

## Wat veranderd is

- Commit: 474c8d2cd2d01e42f61b7a21f34a17f391904f9e
- Bestand: `docs/melden.md` (nieuw, 40 regels). Geen `.gitignore`, geen `bin/`, geen `tests/`, geen `.github/`.
- PR-branch: `docs/melden`, worktree `.worktrees/melden2`, gebaseerd op `main` (dbac8fc).
- Niet gepusht en geen PR geopend: dat doet de boss. Gevraagde titel: `docs: wanneer Discord rinkelt en wanneer niet`; body: `Closes #4` + één zin over de inhoud + één zin dat CI-opzet en ignores bewust buiten de repo blijven; reviewers `iflukeditup,pico-agent-buddy`.

## Nog open

Twee dingen die de boss moet weten, niet dingen die ik stil heb aangepast:

1. Branch `melden` (b735f49) bevat ook een `.gitignore` met `.worktrees/`, `.memory/` en `bin/ci`. Deze spec zegt: geen `.gitignore` in de repo. Ik heb die dus niet meegenomen; `docs/melden` heeft er geen. Wie `docs/melden` merget zonder `melden` houdt geen ignore-regel over voor `bin/ci`, en dan wordt de working tree op deze PC dirty zodra de CI-poort in de checkout staat.
2. De twee branches raken hetzelfde bestand met dezelfde inhoud, dus `melden` en `docs/melden` botsen op `docs/melden.md` als ze allebei naar main gaan. Eén van de twee is genoeg.

Next action: de boss pusht `docs/melden` en opent de PR, of kiest `melden` als de enige branch en laat deze vallen.

## Evidence

Command: `cd /home/mark/projects/graive-robbers && git show melden:docs/melden.md > /tmp/melden-ref.md && diff -u /tmp/melden-ref.md .worktrees/melden2/docs/melden.md && echo IDENTIEK ; git -C .worktrees/melden2 diff --stat main && git -C .worktrees/melden2 status --short --branch && git -C .worktrees/melden2 log -1 --format='%h %s%n%(trailers)'`

Output (last 20 lines):

```
IDENTIEK
 docs/melden.md | 40 ++++++++++++++++++++++++++++++++++++++++
 1 file changed, 40 insertions(+)
## docs/melden
474c8d2 docs: wanneer Discord rinkelt en wanneer niet
Agent-Slug: melden2
Spec: /home/mark/.pi/state/spaces/graive-robbers/specs/melden2.spawn.md
```

Command: `/home/mark/.pi/bin/preflight --only ci --slug melden2 --cwd /home/mark/projects/graive-robbers`

Output (last 20 lines):

```
preflight: docs/melden in /home/mark/projects/graive-robbers
  against dbac8fc (merge base with main), 1 file(s) changed, shape: a checkout with no suite

pass  ci (bin/ci, the pipeline's own jobs, run here)    0s  tree: /home/mark/projects/graive-robbers/.worktrees/melden2
      == bash -n over elk script in bin/ ==
      ok    bin/ci
      == elke *.json parseert ==
      ok    geen *.json in de repo, niets te parsen
      == geen TODO, FIXME of 'for now' ==
      ok    geen halve implementaties
      == tests/ ==
      ok    geen tests/, niets te draaien
      GROEN: alle checks ok
      ci: 4/4 runnable green, 0 skipped, 0 failed

preflight: 1/1 passed (0 cached, 1 ran) on docs/melden in 0s
```

## Thrown away

Niets van de tekst. De `.gitignore` uit de vorige ronde is bewust niet overgenomen, omdat deze spec hem expliciet buiten de repo houdt; de reden staat hierboven bij "Nog open".

## What I would do differently next time

De vorige spec en deze spec gaan over hetzelfde bestand op een andere branch; ik had meteen op `melden` willen doorgaan in plaats van een tweede branch naast de eerste te zetten. Dat had de botsing in punt 2 voorkomen.
