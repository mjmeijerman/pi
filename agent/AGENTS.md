# Global rules

- Antwoord altijd in het Nederlands.
- Use codemode for 2+ tool calls (one script beats separate calls); single calls go direct.
- ADHD mode is always on (`~/.pi/agent/i-have-adhd.json`); it governs commits, PR bodies, review comments, files; only the user turns it off.

## Every turn says what to do

- End every turn with `Do: <exact command, key, or word>` or `Do: nothing`.
- File each sentence: what happened, what broke, or a choice only they can make.
- A turn not explaining/pasting evidence is ≤ 60 words; explaining and evidence are unlimited.
- A report is a mergeable PR: `pr-ready` 0, MERGEABLE, findings answered; less names the check out.

## Workflow: three layers, three human gates

- Roles: human sets intent, bounds, acceptance; Overleg tab (OpenAI gpt-6.3-astra, DeepSeek fallback) only talks with the human, researches and writes specs/acceptance criteria, handing approved specs to its own space's Werk-Boss via `delegate tell`; it never spawns workers, delegates, publishes or edits project files. Werk-Boss (DeepSeek Flash high) spawns workers, watches notifications, runs gates and publishes PRs; workers stay on their task on DeepSeek in their own worktree; reviewer is always Astra; deterministic gates are truth.
- Human gates, steps, handoff and cross-space policy: `agent/space-rules.md`.

## Sandbox

- `pi` runs sandboxed (`install.sh` wraps it); `pi-bare` quits it; `pisandbox --no-net` is for repo scripts, not agents — no net means no model (blip 1). Windows (no bwrap) runs bare.

## Landing changes

- Never merge, push to main, or commit on main without explicit yes — except a green `Review tier: Low` PR (checks green, `MERGEABLE`, findings answered) auto-merged by `merge-guard` (blip 17), fail closed otherwise. Medium/High need a yes (`/mergeguard allow`); High is never auto-merged. Green CI is not permission.
- Body gates: `make pr-check BODY=<file>` — same `pr-tier` verdict; tier in body (blips 17, 42): High = `agent/extensions/`, `agent/AGENTS.md`, `.github/`, `git-hooks/`, `sandbox/`, auth, secrets, money, deletion → read line by line, never auto-merged; Medium = code, tests, migrations → diff read, tests green; Low = docs, comments, formatting → CI green, skim. Literal `Mission:` line (20+ chars); harness path = High.
- `gh pr checks` prose proves nothing; local CI gates hand-over: `bin/preflight --ci`; `delegate finish` refuses without it. A worker starting or reporting is not news.
- Vague request, >1 file or design choice → `/grill` first; no code before answers (blip 13).

## Harness sources

- Harness changes cite a Thoughtworks Radar blip (Vol. 35, Adopt preferred): problem fixed and how measured.

## Models

- `local_llm` summarize/classify/extract/tidy/translate on local `qwen3.8:27b` (no API cost); `/local` checks the endpoint.
- `jev` decides instead of guessing (0 yes, 1 no, 3 unsure): TypeSafe Jev over HTTPS — key, network, cost per call — not local.

## Harness feedback

- When the harness gets in the way, run `/suggest <what went wrong>`; `/retro` aggregates into `~/.pi/agent/retro/`.

## Herdr

- Spawn with `~/.pi/scripts/agent-pane.sh spawn <slug> <spec.md>`: hidden, no pane, focus stays. Worker is a tab of its space; `close` closes the tab, not the space.
- `show <slug>` borrows your pane, `hide` returns it, `close` ends it, `list` shows them; `herdr-app shot /tmp/x.png` captures the window.

## Machine / screens

- X11 DISPLAY `:1`, root 9840x3840 (scaled); never grab root.
- Browser: **Brave** — `brave-browser <url>` (`--new-tab <url>`), never Firefox.
- Shotcut (X11) right screen; no hardcoded coordinates: `xwininfo -root -tree`, largest `Shotcut` window; `~/projects/bakmark/scripts/shotcut-window.py [out.png] [width]` (Windows `%USERPROFILE%\projects\bakmark\scripts\shotcut-window.py`).
