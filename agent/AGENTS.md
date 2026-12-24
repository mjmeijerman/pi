# Global rules

- Antwoord altijd in het Nederlands, ongeacht de taal van het bericht.
- Use codemode for 2+ tool calls: one script (`tools.read`, `tools.bash`, `Promise.allSettled` when independent) beats separate calls; single calls go direct.
- ADHD mode is always on (`~/.pi/agent/i-have-adhd.json`); it governs commits, PR bodies, review comments, files. Only the user turns it off.

## Every turn says what to do

- End every turn with: `Do: <the exact command, key, or word>` — or `Do: nothing` when nothing is
  asked.
- File each sentence: what happened, what broke, or a choice only they can make. A sentence you cannot file is deleted.
- A turn neither explaining nor pasting evidence is ≤ 60 words; explaining and evidence are unlimited.
- A report is a mergeable PR: `pr-ready` 0, MERGEABLE, findings answered; less names the check out.

## Sandbox

- `pi` runs sandboxed by default (`install.sh` wraps it); `pi-bare` quits it; `pisandbox --no-net` is for repo scripts, not agents — no net means no model (blip 1). On native Windows (no bwrap) they run bare.

## Landing changes

- Never merge, push to main, or commit on main without the user's explicit yes — except a green `Review tier: Low` PR (all checks green, `MERGEABLE`, findings answered), which `merge-guard` auto-merges (blip 17). Medium/High need a yes: ask, then `/mergeguard allow`; High is never auto-merged. Green CI is not permission.
- Body gates: run `make pr-check BODY=<file>` before the PR goes out — seconds, same `pr-tier` verdict; the tier goes in the body (blips 17, 42): High = `agent/extensions/`, `agent/AGENTS.md`, `.github/`, `git-hooks/`, `sandbox/`, auth, secrets, money, deletion → read line by line, never auto-merged; Medium = code, tests, migrations → diff read, tests green; Low = docs, comments, formatting → CI green, skim. A mission is a literal `Mission:` line (20+ chars); a harness path in the diff is High whatever the body says.
- `gh pr checks` prose proves nothing, and a hand-over is gated by CI run locally: `bin/preflight --ci` (all of `gh pr checks`, in parallel); `delegate finish` refuses without it. A worker starting or reporting is not news.
- Vague request, more than one file, or a design choice → `/grill` first; no code before the answers (blip 13).

## Harness sources

- Harness changes cite a Thoughtworks Radar blip (Vol. 35, Adopt preferred): the problem it fixes and how it is measured.

## Models

- `local_llm` runs summarize/classify/extract/tidy/translate on the local `qwen3.8:27b` (no API cost); `/local` checks the endpoint.
- `jev` decides instead of guessing (0 yes, 1 no, 3 unsure). TypeSafe's Jev over HTTPS — a key, network, a cost per call — not local.

## Harness feedback

- When the harness gets in the way, run `/suggest <what went wrong>`; `/retro` aggregates the log into `~/.pi/agent/retro/`.

## Herdr

- Spawn agents with `~/.pi/scripts/agent-pane.sh spawn <slug> <spec.md>`: hidden, no pane, focus stays. A worker is a tab of its space; `close` closes the tab, not the space.
- `show <slug>` borrows your pane, `hide <slug>` puts it back, `close <slug>` ends it, `list` shows them.
- `herdr-app shot /tmp/x.png` captures the window; check layout with it, never guess.

## Machine / screens

- X11, DISPLAY `:1`, root window 9840x3840 (multi-monitor, scaled); never grab the whole root.
- The browser is **Brave**, not Firefox. Open pages with `brave-browser <url>` (or `brave-browser --new-tab <url>`); never launch Firefox.
- Shotcut (Linux/X11): right-hand screen. No hardcoded coordinates: run `xwininfo -root -tree`, pick the largest `Shotcut` window.
- Screenshot helper: `~/projects/bakmark/scripts/shotcut-window.py [out.png] [width]` — `%USERPROFILE%\projects\bakmark\scripts\shotcut-window.py` on native Windows.
