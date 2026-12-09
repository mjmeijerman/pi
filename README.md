# pi agent config & security setup

This repository is the pi coding-agent configuration for this machine: skills, always-on extensions, and a multi-layer secret-protection setup for git.

## Contents

| Path | What |
|---|---|
| `agent/skills/` | 8 pi skills: `achterhoek-agenda`, `cost-optimizer`, `ethical-hacker`, `gh-repo-scan`, `github-workflow`, `questionnaire`, `secret-guard`, `ui-ux` |
| `agent/extensions/` | 16 always-on extensions: `clock-times`, `cost-optimizer`, `desktop-notify`, `dictation`, `discord-notify`, `feedback-flywheel`, `herdr-agent-state` (installed by herdr), `herdr-resume-map`, `local-llm`, `merge-guard`, `om-autostart`, `sandbox-badge`, `secret-guard`, `self-learn`, `session-nudge`, `usage-footer` |
| `agent/prompts/` | prompt templates: `/grill` (interview the plan before coding, blip 13) |
| `git-hooks/` | global secret-scan hooks (`pre-commit`, `commit-msg`, `pre-push`) + installer |
| `git-vuln-scan` | pre-push agent vulnerability scan (GitHub pushes) |
| `git-templates/` | `git init` template that installs the vuln-scan hook into new repos |
| `gitignore_global` | global gitignore for secret files |
| `sandbox/` | bubblewrap launcher + policy selftest (`pi-sandbox.sh`) |
| `herdr-mods/` | Herdr window mods: `prs` shows open pull requests with merge |
| `bin/` | `space` makes a durable space for one project; `delegate` runs one worker at a time in it and `notify-boss` tells the Boss tab that a worker (or a self-learn learner) has news, so a boss that is not polling is told rather than polling; `publish` opens or refreshes a worker's pull request from its report, whose `Title:` line names it (else the branch's first commit); `guard` is the supervisor that puts those spaces and their Boss tabs back; `notify` posts one line to a Discord webhook (`--set` / `--test` / `--dry-run` / post); `preview-check` opens a local page in chromium, clicks it and asserts what changed, so a UI diff gets a screenshot and one summary line beside the tests |
| `scripts/` | session report / prune helpers + Herdr pane launcher |
| `docs/` | Radar conformance audit and the agent working playbook |
| `install.mjs` | the installer engine, one file for Linux, macOS and Windows (config, hooks, bin entries, services) |
| `setup.mjs` | the interactive pass: per skill, per extension, per AGENT rule and per key, then `install.mjs` |
| `install.sh`, `setup.sh`, `setup.ps1` | the entry points: `install.sh` execs the engine, `setup.sh` and `setup.ps1` install Node (and git) first, then exec `setup.mjs` |
| `INSTALL.md` | quick start on a bare machine: prerequisites, one command per OS, the questions in order |
| `docs/install.md` | the install reference: every flag, the environment overrides, what lands where, per-OS facts, uninstall, troubleshooting, secrets |
| `Makefile` | `setup` / `bootstrap` / `verify` / `hooks` / `update` / `uninstall`, plus `mutate` / `mutate-full` for mutation testing (blip 2) |

## Rebuild this exact machine on another PC

```bash
git clone https://github.com/mjmeijerman/pi.git ~/.pi   # or anywhere; setup copies what it needs
cd ~/.pi
./setup.sh            # asks what to keep, then installs
pi
```

`setup.sh` installs Node 24 (and git) through the OS package manager when it is
missing, then runs `setup.mjs` (the questions) and `install.mjs` (the install) —
both plain Node 24 with no dependencies. On Windows `setup.ps1` is that first
step. They run on **Linux, macOS and Windows**.

Quick start for a bare machine: [INSTALL.md](INSTALL.md). The reference — what it
asks in which order, every flag, the per-OS differences, uninstall and
troubleshooting — is [docs/install.md](docs/install.md). `node setup.mjs --help`
prints the flag list from the same table the parser reads; do not restate the
flags here, they have one home.

Preflight, once per machine: Node 24 (`.node-version`, pinned from `mise.toml`)
and `git`. On Windows, run them from Git Bash or PowerShell.

`install.mjs` is non-interactive and idempotent: skills, extensions,
`settings.json`/`models.json`/`keybindings.json`/`i-have-adhd.json`/`package.json`,
`~/.pi/sandbox` + `~/.pi/scripts` (AGENTS.md names them by absolute path), the
global git hooks plus their `init.templateDir` layer, the global gitignore,
`git-vuln-scan`, `pisandbox`, `pi-bare`, the Herdr "Pi (bare)" menu row, the
managed `pi()` sandbox wrapper in `~/.bashrc`/`~/.zshrc`, `herdr-app` (vendor
installer), this checkout's own `bin/` tools on `PATH` (`space`, `delegate`,
`guard`, `jev`, `local-run`, `pi-bare`, `pi-sandboxed`, `preflight`, `pr-ready`,
`publish`), the `harness` space a fresh install comes up with, and the guard
service. Its sections keep the old `install.sh` numbering
0..5, so a reader can map one file onto the other.

A second run writes nothing. It never replaces a file you may have edited in
place: Herdr mods, `herdr-app/programs.json`, anything outside the
`# >>> pi sandbox >>>` markers, and an existing `AGENTS.md` rule set (that one
`setup.mjs` asks about).

| What | Linux | macOS | Windows |
|---|---|---|---|
| sandbox (`bubblewrap`) | installed and wraps `pi` | not available — one line, no failure | not available — one line, no failure |
| bin entries in `~/.local/bin` | symlinks | symlinks | copies (a symlink needs elevation or Developer Mode) |
| guard service | systemd user unit, enabled | launchd plist, installed by default (`PI_SKIP_SYSTEMD=1` turns it off) | Task Scheduler entry at logon, installed by default, running the guard through the Git for Windows `bash.exe` it resolves |
| session resume | `systemd/herdr-resume.service` at login | none yet — a reboot leaves each tab a plain shell | Task Scheduler entry `pi-resume` at logon, installed by default, running `scripts/herdr-resume.mjs` hidden through `wscript.exe` |
| weekly timers (`pi-evals`, `pi-retro`) | systemd timers | skipped, one line | skipped, one line |
| `herdr-app` | `curl … install.sh \| sh` | same | `irm … install.ps1 \| iex` |

Everything above is one table in `scripts/install-lib.mjs` (`OS_PLAN`) plus one
copy-vs-symlink helper — three places at most, on purpose.

`setup.mjs` asks, with a default on every question and `-y` for the defaults:
skills (one per `agent/skills/` entry), extensions (one per
`agent/extensions/*.ts`), the agent rules (one per bullet in `agent/AGENTS.md`,
shown as `rule 4 of 17` across its 7 sections), and the two keys. Answers are
recorded in `~/.pi/state/setup.json`, so a dropped rule stays dropped;
`--reask` ignores the record. A key is asked with the terminal echo off, never
printed and never logged, and written only to the file that owns it
(`agent/deepseek.key`, `agent/env.secret`, both mode 600). The optional extras it
offers, both defaulting to no, are the local ollama model (`qwen3.8:27b`, ~17 GB)
and the faster-whisper venv for dictation (~2.5 GB).

`./setup.sh -y --no-keys --no-apt --no-verify` is the CI-shaped run: it is what
`.github/workflows/install-matrix.yml` executes on `ubuntu-latest`,
`macos-latest` and `windows-latest`, twice, with a throwaway `HOME` and
`PI_SKIP_NETWORK=1`, then asserts the manifest and that the second run changed
nothing (`scripts/verify-install.mjs`).

`make setup` runs `./setup.sh`. `make bootstrap` runs the subset that touches no
secrets and no system packages (`--no-apt --no-verify`).

### When to stop and go back (revert triggers)

The port is worth keeping only while these hold. Hitting one means report it and
stop, not grind:

1. a Windows install that needs manual fixes to work;
2. per-OS special cases spreading past three places (the `OS_PLAN` table, the
   copy-vs-symlink helper, and the service step);
3. the CI matrix unavailable — no Windows or macOS runner, or a job that has to
   be skipped to stay green;
4. more than one worker-day across two attempts without a green matrix run;
5. start-at-login on macOS or Windows proving flaky.

### Spaces

A **space is a project**. One Herdr space holds one project, one worker at a
time, and the record that says so. To make one, press `alt-shift-n` in Herdr: a
new tab asks name, where the project comes from (a folder on disk, or a URL to
clone), and whether it is a git project, then writes the record, so the guard
keeps it. On a terminal `bin/space new` asks the same questions in the same
order. From a shell `space new <name>` names the space and takes the folder you
are standing in, asking nothing. The `+` beside the
spaces is Herdr's own `space.new` — a space with no record, which the guard does
not keep.

```bash
bin/space new --name myproject --project ~/projects/myproject   # or --clone <url>, --no-git, --kind harness, --tab-name Boss, --argv '["pi"]'
bin/space list                                                  # slug, kind, project, git, tabs, open|closed
bin/space show myproject
bin/space rules                       # the space's rules; a slug unless you are in the project
bin/space rules --render --all        # re-render every space's rules from agent/space-rules.md
bin/space ask other "does gate x hold?"   # one question, on the record, into that space's Boss tab
bin/space answer 2026-12-08-a1b2c3 "it does"   # the asked space answers, back into the asker's tab
```

`bin/space ask` writes the question to *this* space's `asks/<id>.json`, sends
`ask <id> from <space>: <question>` into the other space's Boss tab, and prints
`ask <id> → <slug>`; a space with no live Boss tab is refused and the file is removed
again. `bin/space ask --list` prints the open ones, newest first, and
`bin/space answer <id> "<reply>"` flips that same file to `answered` and sends the
reply to the asking space's tab. A template change in `agent/space-rules.md` reaches
every existing space with `bin/space rules --render --all` (`--dry-run` prints the
diff, `unchanged` means it already matched) instead of editing 14 files by hand.

`space new` opens the Herdr space, writes `~/.pi/state/spaces/<slug>/space.json`, and
renders the space's rules into `~/.pi/state/spaces/<slug>/space-rules.md`: one project
per space, one worker at a time, a new worker only after the previous pull request is
merged, and the boss never edits files itself. **Nothing is written into the project** —
the rules used to arrive as a `<!-- pi-space:begin -->` block in the project's
`AGENTS.md`, which meant harness rules in somebody's repository, and two projects lost
their own rules to it. `bin/space rules [<slug>]` prints the file (the slug defaults to
the space the current folder belongs to), and `agent/extensions/space-rules.ts` puts it
in the system prompt at every agent start, resolving the space by the longest project
path that contains the session's cwd.

The record keeps the Boss tab's **name** (`boss`) and the **argv** it was opened
with (`boss_argv`, `["pi"]` unless `--argv` says otherwise); `uberboss_tab` is
that tab's Herdr id and nothing else. The guard reopens the tab by that name and
that argv, never by the id, and it opens nothing at all in a space no record
describes.

A space also has a **kind**, and the space decides it, not the session that
compacted inside it: `--kind project` (the default, and what a record written
before the field existed reads as) or `--kind harness` for this pi checkout. The
kind is what a learner in that space may change — a harness learner edits `bin/`,
`agent/`, `scripts/`, `git-hooks/`, `docs/`, `README.md`, `install.mjs`, runs bare
and publishes its own branch; a project learner writes that project's `AGENTS.md`
and nothing else, sandboxed, through the publish broker. Docs say one harness space
per machine; nothing enforces it, because a second one is a second copy of the
harness to disagree with the first.

`bin/delegate` reads the space from where it is run: it takes the longest project
path that contains the cwd, so `cd ~/projects/myproject && bin/delegate spawn …`
is already inside that space. `--space <slug>` names one explicitly, and a folder
no space claims is refused with the `bin/space new` command that fixes it. Specs,
reports and the worker record live in the space, not in one global list. A space
with no `.git` skips the whole git half: no branch, no worktree, no PR.

A worker is a tab in the space that asked for it, not a space of its own: `spawn`
opens `herdr-app do tab.new --space <id> --focus false`, so the person stays on the
tab they were reading, and `close` closes that tab rather than the space — a
finished worker cannot take the boss's desk with it.

A learner is a tab too, in the space whose project compacted — found by the longest
space project that contains the session's cwd (`agent/extensions/self-learn.ts`,
`learnerSpace`). No space owns the cwd and the compaction teaches nothing: one line
in the session, no launch, no queue file. The kind of that space decides the rest —
sandboxed or bare, harness paths or `AGENTS.md` — and the learner reads it from its
queue file rather than deciding for itself.

A durable space is supervised. `~/.pi/bin/guard` — this repo's `bin/guard`, installed as the systemd user unit `systemd/pi-guard.service` (`ExecStart=%h/.pi/bin/guard`, enabled at login) — runs a pass every 20 seconds over the
records in `~/.pi/state/spaces/`: a space that is gone is rebuilt from its record
(same name, same project folder, same Boss tab name, plus the tabs the record
lists), and a space whose Boss tab is gone gets that one tab back — from its
resume entry, so the boss comes back with its conversation. A tab a person closed
stays closed once its entry is gone from the record: `bin/space tab forget <slug>
<name>` removes that one entry (the Boss excepted — a space nobody wants is
`bin/space forget <slug>`), and `bin/space tab list <slug>` says which ones there
are. Its worker tabs do
not come back: a finished worker's tab stays closed, and only
`delegate wait --forever` restarts a worker. Nothing is ever closed, renamed or
moved, a space whose project folder is gone is reported with
`bin/space forget <slug>` and skipped, and a forgotten space is left alone. `forget` asks on a
terminal and takes `--yes` from a script, because the record is what the guard reopens from.
`bin/guard --once` is one pass, `--space <slug>` one space, `--dry-run` the plan
with no call to the app. The installer makes the `harness` space itself; the
guard is what repairs it — and the Boss tab its record names — after a reboot.

### Herdr window

`herdr-mods/prs` is a mod for the Herdr app: open pull requests on the left,
the diff on the right, and what you do about it underneath.

Left: **every open pull request you can see** — your own repositories, your
organisations and anything you are involved in — grouped by repository with the
number of open PRs next to the name; click the repository to fold it away,
review requests come first, with author, age, a green check, `!` for failing
checks and `≠` for conflicts. Click one and the right side shows its diff: file
headers with `+n −n` counts, hunk headers, line numbers, a filled green/red sign
gutter, tinted added and removed lines, horizontal scroll.

Right, below the diff: a note field with `approve`, `request changes` and
`comment`, then four buttons that each start **a new agent** — a new tab in the
space that owns the PR's repository, with the job as its first message. The
space is the one whose project is the repository's local clone or its nearest
ancestor (`~/.pi/state/spaces/<slug>/space.json`), and the line under the
buttons says which one that is before anything is pressed. When no space owns
the repository nothing is started: the view says so and offers `create a space
for it`, which opens the durable mod's New form — this mod never makes a space
itself, so a button cannot quietly start a second boss in the wrong project:

| button | the agent is asked to |
| --- | --- |
| `1 review the PR` | read the diff and its surroundings, post one review, touch no code |
| `2 fix pipeline` | read the failing job, reproduce it, fix the cause, push to the branch |
| `3 fix merge conflicts` | merge the base branch in, keep both intents, run the tests, push |
| `4 fix review comments` | address each comment, reply where it disagrees, push |

The new agent starts in that space's project, where the project's `AGENTS.md` and the
space's rules (`bin/space rules`) make it hand the job to a worker in the
repository's local clone when one can be found (a few usual roots are probed for a matching `origin`), and to clone it
first when there is none. Every task says: never merge, never push to main. No
button ever types into an agent that is already running.

| key | does |
| --- | --- |
| `↑` `↓` / `j` `k` | move |
| click a changed line | pick it: its number turns into `#` and a comment box opens underneath it |
| `[` `]` | move the line cursor without the mouse |
| `post comment` in that box | posts the text as a review comment on that line and starts an agent that fixes it; the line stays picked |
| `a` `x` `c` | approve · request changes · comment (note required for the last two; `x` and `c` also start an agent on the comments) |
| `m` | merge, squash — press twice. The row leaves the list the moment GitHub confirms it, then the local clone's main is fast-forwarded and the merged branch is deleted there |
| `1` `2` `3` `4` | the four agent actions |
| `o` | open the PR in the browser |
| `r` | refresh (it also repolls every two minutes) |
| `esc` | drop the picked line, then the pending review |

Both note boxes are multi-line: Enter starts a new line and never posts, the box
grows to four rows and then scrolls, and posting is only ever the button next to
it. The box under the diff is the comment on the picked line; the box at the
bottom is the note that goes with the whole-PR review.

A line note goes out as a one-comment review (`POST /pulls/<n>/reviews` with
`event: COMMENT`), so added and context lines use `side: RIGHT` with the new
line number and removed lines `LEFT` with the old one. Then a new agent in the
space that owns the repository is told which file and line the note is on, what
it says, and to reply to the comment once it is fixed.

It lives in the `Apps` space, `Pull requests` tab. Rebuild on a new machine:
`install.sh` copies the folder into `$HOME/.config/herdr-app/mods/` when the app
is installed. A later install keeps it and refreshes it, file by file: a file you
did not touch is updated to the version in the tree, and a file you edited in
place is kept exactly as it is, with a line saying which one. What the installer
wrote is recorded in `$HOME/.config/herdr-app/mods-installed.json`, so it can
tell its own old copy from your edit. A mod folder written before that record
existed is kept whole (the install cannot tell which file is yours), and
`./install.sh --update-mods` refreshes it — that flag overwrites your edits too,
so it is the one thing to run when you want the tree's version back. There is
no `cp` to remember. Then, first time only:
```bash
herdr-app do space.new --name Apps --folder "$HOME"
herdr-app do tab.new --space <space-id> --name "Pull requests" --mod prs
```

What the merge does locally, in the repository's clone (found by name in `$HOME`,
`$HOME/code`, … and matched on its `origin` URL): `git fetch --prune`, then the
default branch is brought up to date — `merge --ff-only` when it is checked out,
`branch -f` when it is not, so main follows the merge either way. Before that it
switches off the merged branch when that branch is checked out and its tracked
files are clean (untracked files do not count, they never block a checkout).
Then the merged branch is deleted — `<code>-D` because a squash merge never makes
it an ancestor — and only after checking it pointed at exactly what was pushed
upstream. Uncommitted changes, local commits, or a default branch that is not a
fast-forward are reported in the sentence at the top instead of being forced.

### Pi sessions come back after a reboot

A reboot used to end every open pi session. Herdr keeps the terminals, but on
purpose it replaces a lost program with a plain shell in the same tab and folder
and never re-runs it (`hc --skill`, `hc keep`) — so the conversation was on disk
and the tab was empty. Two pieces close that gap, and nothing else:

1. `agent/extensions/herdr-resume-map.ts` writes one small JSON file per hc
   terminal, in `agent/herdr-resume/`: the session file, the command line that
   reproduces the launch (wrapper, flags, model), the folder, and the space/tab
   labels. It rewrites it on a session switch, and does nothing at all outside a
   Herdr terminal (`$HC_TERMINAL_ID` unset).
2. `scripts/herdr-resume.mjs` runs once per login: `systemd/herdr-resume.service` on
   Linux, and the `pi-resume` Task Scheduler entry on Windows (macOS registers no
   entry yet — there a reboot still leaves each tab a plain shell). It waits for
   the core, then for each terminal that came back as a *shell* it
   types `exec <the recorded command> --session <the recorded file>` into that
   terminal. Same tab, same folder, same conversation; pi starts idle, waiting
   for you.

What it refuses to do: resume a terminal something is already running in (never
two pi in one tab), resume when the session file is gone, resume a launch it
cannot rebuild (`mode: unknown` rather than a guess — a sandboxed worker must not
come back unsandboxed), or touch a terminal that never held pi. Every decision is
one timestamped line in `agent/herdr-resume/restore.log`, and a second run in the
same boot types nothing.

No terminal output is ever written to disk: no screen capture, no scrollback, no
pane history. The map holds paths and arguments, not screen text.

Two things worth knowing:

- A first-run shell prompt can eat the first character of the pasted line (zsh's
  new-user menu does exactly that). The script checks that the command actually
  started and, if nothing did, types the line once more; if that also fails it
  says so in the log and leaves the entry unmarked instead of pretending.
- The launch mode is read from the markers the wrappers export (`PI_BARE`,
  `PI_SANDBOX_MODE`, `PI_SANDBOX_NET`, `PI_WORKER`). Those markers are inherited
  by children, so a pi started *inside* another pi's environment is recorded with
  the environment it inherited. Starting Herdr from a plain login shell is the
  normal case and the only one that is guaranteed.

### What is not in git, and why

| Not tracked | Why | How it comes back |
| --- | --- | --- |
| `agent/deepseek.key` | Secret | Prompted by `setup.sh`, written mode 600 |
| `agent/auth.json`, `models-store.json` | Provider tokens | `pi auth` |
| `agent/sessions/` | Conversation history | Not restored; starts empty |
| `agent/herdr-resume/` | One file per Herdr terminal: what to type to bring that pi session back | Rewritten by `herdr-resume-map` as sessions run |
| `agent/bin/` | `fd`/`rg` extracted by pi | Re-extracted on first run |
| `agent/dictation/venv/` | 2.5 GB of wheels | `--with-dictation` |
| `agent/npm/`, `agent/git/` | Installed packages | `pi update --extensions` |
| `agent/suggestions.jsonl`, `agent/retro/` | Local feedback log and its weekly digest | Starts empty; `make retro` recreates the digest and `last-run.txt` |
| Ollama model weights | 17 GB | `--with-ollama` |
| `werken-met-ai.pdf` | 15 MB third party | Radar site |

`install.sh` alone (config + hooks, no interactivity) still works, and installs pi
when it is missing: `./install.sh`, or `./install.sh --no-install-pi` to leave pi
out. It is idempotent — re-run it any time, including when you suspect the hooks
are gone.

## Following the Technology Radar

The harness is deliberately shaped by the [Thoughtworks Technology Radar](https://www.thoughtworks.com/radar) — currently **Volume 35, November 2026**. `agent/AGENTS.md` names the Radar as the source of every harness rule, and each change here should trace back to the blips in the table below; the per-blip audit is `docs/radar-conformance.md`.

Where this repo came from, in Radar terms:

| Blip | Ring | What it produced here |
|---|---|---|
| #1 agent sandboxing | Adopt | `sandbox/` bubblewrap launcher |
| #29 harness quality evaluation | Assess | `agent/extensions/__tests__/` |
| #30 local coding models | Assess | `local_llm` tool on the local qwen model |
| #11 feedback flywheel, #25 agent suggestion box | Trial / Assess | `/suggest`, `/retro`, and `make retro` weekly from `systemd/pi-retro.timer`; `agent/extensions/self-learn.ts` judges each compaction behind a gate that needs repetition before it spends a model call — two identical failed tool calls, the same CI check red on two branches or in two workers' reports, the same gate or override recorded by two workers, two learners that died without a proposal, two of the user's own "again" lines, or one `/suggest` note — and then starts a separate pi session that writes one proposal |
| #26 context profiling | Assess | `scripts/session-report.mjs` |
| #36 agent instruction bloat | Caution | lean `AGENTS.md`, rules replaced by hooks where possible |

The edition PDF is not committed (15 MB, third-party, read once) — read it from the Radar site instead.

## Observational memory

Long sessions are compacted by [`pi-observational-memory`](https://github.com/michielpapenhove/pi-observational-memory) (community fork of Amos Blomqvist's extension) instead of Pi's default threshold compaction. It observes ~10k-token chunks, keeps an index plus topic files in `.memory/<session-id>/`, and compacts at `observational-memory.compactAtContextTokens` (set to 120k here, under the 150k working limit).

`agent/extensions/om-autostart.ts` enables it at session start — the extension's own gate defaults to off, so without it every session needs a manual `/om on`. Pi's built-in `compaction.enabled` threshold stays as the far-away last resort.

Notes: the worker models are configured separately from the chat model (`deepseek-flash`, medium/high thinking), `.memory/` is in the global gitignore, and `/om:status` shows memory path, coverage and worker cost.

## Protection layers

1. **Secret-guard extension** — secrets never reach the model: user-input redaction, tool-call blocking (`.env`, keys, credentials), tool-output redaction, always-on system-prompt rules, a per-turn flow ledger that refuses an off-machine send once a secret-shaped file was touched in the same turn, audit log at `~/.pi/agent/secret-guard.log` (pattern names only, never values).
2. **Cost-optimizer extension** — token-minimal responses, same professional quality (always active).
3. **Git `pre-commit`** — blocks staging secret files or values (name + content scan).
4. **Git `commit-msg`** — blocks secret commit messages.
5. **Git `pre-push`** — scans every pushed commit (contents, filenames, messages); catches `--no-verify`/`-f` commits. Last gate before secrets leave the machine.
6. **`git-vuln-scan`** — interactive agent vulnerability review on GitHub pushes (choose `c`ontinue / `f`ix / `a`bort).
7. **Global gitignore** — `.env`, `*.pem`, `*.key`, credentials, etc. are never staged by `git add .`.

Repo-local hooks are preserved: the global wrappers chain to your repo's own `.git/hooks/<name>`.

## Commands

| Command | Effect |
|---|---|
| `/secretguard status` | show whether protection is active |
| `/secretguard allow` | process secrets this session (not recommended) |
| `/secretguard block` | re-enable protection |
| `/skill:cost-optimizer` | load the cost-optimizer skill explicitly |

## Overrides (last line of defense is you)

- `SKIP_SECRET_SCAN=1 git commit/push …` — skip secret scan for one operation
- `git commit --no-verify` / `git push --no-verify` — skip all hooks
- `git add -f .env` — force-stage a gitignored file (pre-commit still blocks it)
- `SKIP_VULN_SCAN=1` — skip the agent vuln scan for one push
- Repos that set their own `core.hooksPath` (e.g. husky) bypass the global wrappers
- Installer env flags: `PI_SKIP_NETWORK=1` (no vendor download, no `herdr-app`
  entry), `PI_SKIP_SYSTEMD=1` or its alias `PI_SKIP_SERVICES=1`
  (copy units, enable nothing, register no login entry — the guard is what
  repairs a space after a reboot, so this is the one way out of it),
  `PI_ENABLE_SERVICES=1` (accepted, no longer needed: the macOS/Windows login
  entry is the default),
  `PI_ALLOW_MISSING_PI=1` (skip pi on a box without it — CI only; the installer
  installs pi by default),
  `PI_DRY_RUN=1`, `PI_PLATFORM=win32|darwin|linux` (exercise another OS's
  branches from one host — the CI matrix and the tests use it)

## Updating

```bash
cd ~/.pi
make update        # git pull + reinstall
```

## Uninstalling (on any machine)

```bash
make uninstall     # unset the global git config keys
rm -rf ~/.pi/git-hooks ~/.pi/gitignore_global ~/.git-templates ~/.local/bin/git-vuln-scan
```

## Verifying

```bash
make verify
```

Expected output: `pi` found, `hooksPath` = `~/.pi/git-hooks`, `excludesFile` = `~/.pi/gitignore_global`, `templateDir` = `~/.git-templates`, `git-vuln-scan` found. In pi itself, `/secretguard status` should report protection active.

## If a secret ever leaked

If a secret was committed and pushed (or shared anywhere), it must be **rotated** — git history is permanent. Treat it as compromised. The hooks prevent this from happening in the first place; they cannot undo it.
