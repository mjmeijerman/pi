# Install reference

Owner: Mark Meijerman (`mjmeijerman`)
Review: 2027-05-20 — whenever the flag table in `scripts/install-lib.mjs`
(`ENGINE_FLAGS`) changes: `node setup.mjs --help` is the copy this page has to
match, and `scripts/tests/install-help.test.mjs` holds the help text to the parser.



`setup.mjs` asks, then installs. `install.mjs` is the non-interactive engine that
does the installing. `setup.sh` is the bootstrap: it installs what the engine
needs (Node, and git where it can) before `node setup.mjs` can run at all,
because a shim that starts with `exec node` cannot install node. `install.sh`
stays a five-line shim over `install.mjs`; `node install.mjs` is the
non-interactive entry point.

Quick start: [../INSTALL.md](../INSTALL.md). Repairing and verifying an existing
Linux install by hand is [docs/recover-linux.md](recover-linux.md).

Contents:

1. [Prerequisites](#prerequisites)
2. [The questions, in order](#the-questions-in-order)
3. [Flags](#flags)
4. [Environment overrides](#environment-overrides)
5. [What lands where](#what-lands-where)
6. [Linux specifics](#linux-specifics)
7. [Second run, and switching things off](#second-run-and-switching-things-off)
8. [Troubleshooting](#troubleshooting)
9. [Secrets](#secrets)

## Prerequisites

The installer does the rest:

```bash
./setup.sh
```

The bootstrap installs Node at the major `.node-version` pins — 24, the same
number `mise.toml` writes — and npm, plus git where the package manager allows
it, through the first package manager it finds: `apt-get`, `dnf`, `pacman` or
`mise`. It announces every command before running it, says so before `sudo`,
re-reads `node` from `PATH` afterwards (a fresh install is usually not in the
`PATH` this shell inherited) — looking where the manager that ran puts its
binaries, so a `node` that was already earlier on `PATH` cannot answer for the
one the install just wrote — and then execs the engine. A failed install prints
the line that does it by hand and the next prerequisite still runs. Nothing needs
`gh`; the installer falls back to an https clone.

`PI_SKIP_PREREQS=1` or `--skip-prereqs` turns the whole step into skip lines —
CI, and anyone who manages node with mise/nvm/asdf on purpose.

The block below is what the bootstrap runs, and the manual answer when a machine
has no package manager at all. It checks itself: `git --version`,
`node --version` and npm answering is the whole of "is my machine ready". Reopen
the shell after installing by hand, because `PATH` is read once at start; the
bootstrap does that re-read for you.

### Linux, in bash or zsh

`setup.sh` picks the first of `apt-get`, `dnf`, `pacman`; by hand:

```bash
# Debian, Ubuntu
sudo apt-get install -y git nodejs npm
# Fedora, RHEL
sudo dnf install -y git nodejs npm
# Arch
sudo pacman -S --needed git nodejs npm
git --version
node --version
npm --version
command -v git node
```

Only the first block applies to your machine; the other two are there so nobody
has to translate `apt-get` by hand. A distro `nodejs` below 24 fails the
`node --version` line: `mise use -g node@24` (or nvm) is the fix, not a second
package manager.

## The questions, in order

`node setup.mjs`, or `./setup.sh`. Run it from the clone. Every question has a default and `-y`
takes all of them; with no terminal (`stdin` not a TTY) the defaults are used and
each line says so.

| # | Step | What it asks | Default |
|---|---|---|---|
| 1 | prerequisites | git, node and npm: whatever is missing is installed with the first package manager found, each command printed before it runs. No question — it happens before the questions, and `--skip-prereqs` turns it into skip lines | **install** |
| 2 | pi | `install pi with npm?`, asked only when no `pi` is on PATH (a pi found on disk under pnpm or `/usr/local/bin` is put on `PATH` instead of asked about); the sub-line is the exact command that will run | **yes** |
| 3 | system packages | `sudo apt-get install -y` for the binaries missing from `bwrap`, `jq`, `arecord`, `curl`, `gh` | **no** |
| 4 | skills | one question per skill directory in `agent/skills/`, plus anything already in `~/.pi/skills` that the repo does not carry. Description read from the skill's `SKILL.md` | **keep** |
| 5 | extensions | one question per `agent/extensions/*.ts`, description read from the file's first comment | **keep** |
| 6 | agent rules | one question per bullet rule in `agent/AGENTS.md`, shown as `rule 4 of 17 — <first line>`, walked through the 7 sections in file order | **keep** |
| 7 | keys | the DeepSeek key, then `TYPESAFE_API_KEY` for jev | empty **skips** |
| 8 | optional extras | pull the local model `qwen3.8:27b` (~17 GB) with ollama; build the faster-whisper venv (~2.5 GB) and install `dictation/requirements.lock` into it | **no**, both |

A 17-rule answer set has 17 answers, and the installed `AGENTS.md` is written from
them: drop a rule and its paragraph goes with it, and a section whose rules are
all dropped loses its heading too. Keeping every rule reproduces
`agent/AGENTS.md` byte for byte.

Answers are recorded in `~/.pi/state/setup.json`, keyed by a slug built from each
rule's first six words. That folder is local machine state, not harness code: the
repo's `.gitignore` carries `state/`, so `git status` in `~/.pi` stays clean after
a fresh install and nobody wonders whether the answers are theirs to commit.
A second run asks only about what that file does
not cover, so a dropped rule stays dropped. `--reask` ignores the record and asks
about everything again.

Between the questions and the install, the keys (step 6) are the only interactive
part: input echo is off (`setRawMode`), a value is never printed and never logged,
and it is written only to the file that owns it. With `--no-keys`, or with no
terminal, nothing is asked and the missing key is stated once.

After the answers: `install.mjs` runs, then the pi packages in `settings.json` are
reconciled (`pi update --extensions`, skipped with `PI_SKIP_NETWORK=1`), then git
identity and `gh auth` are reported (never changed for you), then the optional
extras, then the verification block unless `--no-verify`.

## Flags

`node setup.mjs --help` and `node install.mjs --help` print the same tables these
lines come from — one flag table per engine in `scripts/install-lib.mjs`, read by
the parser and by `--help`, and
`scripts/tests/install-help.test.mjs` fails if the two ever disagree.

| Flag | Engine | What it changes |
|---|---|---|
| `-y`, `--yes` | setup | Accept every default: the full set, no prompts |
| `--skills=a,b` | both | Only these skills; no question per skill |
| `--extensions=a,b` | both | Only these extensions; `.ts` optional in the name |
| `--rules=all` | setup | Keep every rule (the same as the default) |
| `--rules=none` | setup | Drop every rule |
| `--rules=keep:1,2` | setup | Keep only the named rule numbers |
| `--rules=drop:3,4` | setup | Drop the named rule numbers, keep the rest (`--rules=drop:3,4` on the 17-rule file writes a 15-rule `AGENTS.md`) |
| `--no-keys` | setup | Never ask for a key |
| `--dry-run` | both | Print what would be written (and each command), change nothing — including the state file |
| `--reask` | setup | Ask again about everything the state file records, and overwrite the answers |
| `--no-apt` | setup | Never call `sudo apt-get` |
| `--skip-prereqs` | both | Never check or install git, node and npm — the same as `PI_SKIP_PREREQS=1` |
| `--no-verify` | setup | Skip the verification block |
| `--force-key` | setup | Replace an existing `deepseek.key` instead of leaving it alone |
| `--with-ollama` | setup | Pull the local model without asking |
| `--with-dictation` | setup | Build the dictation venv without asking |
| `--install-pi` | both | Accepted and does what it always did — installing pi is the default now, so passing it changes nothing and an old script keeps working |
| `--no-install-pi` | both | Never install pi and never ask: the install carries on without it, and `pi` stays missing. Setup stops asking about it too |
| `-h`, `--help` | both | Print the flag list and exit 0 |

An option neither engine knows is an error, not a silently ignored argument:
`!! unknown option: --bogus (try --help)`, exit 1.

`--rules=` takes the answers from the command line, so it also applies them: an
existing `AGENTS.md` that differs is rewritten without the confirm prompt the
interactive path asks.

## Environment overrides

These are read by the code that runs, not by the docs: every row below is a
variable one of the two engines or `scripts/install-lib.mjs` reads.

| Variable | Read by | What it changes |
|---|---|---|
| `PI_AGENT_DIR` | both | The agent config directory, default `~/.pi/agent`. Everything else (`~/.pi`, hooks, state file) is derived from it |
| `PI_SPACE_ROOT` | install | Where the space records go, default `~/.pi/state` — `bin/space` and `bin/delegate` read the same variable |
| `PI_HOME` | both | The checkout a copied `space`, `delegate` or `guard` reads `state/` and `agent/space-rules.md` from. The installer writes it into each copy it makes (copy mode has no symlink to follow back), so a copied tool finds its checkout's `state/`; a symlink install never needs it. `bin/space list` names the directory it read, and `PI_HOME` is the answer to a wrong one |
| `PI_SKIP_NETWORK=1` | both | No vendor download, no package reconciliation |
| `PI_SKIP_PREREQS=1` | both | No package manager is called: the prerequisites step prints skip lines. What CI uses, since a runner has no package manager to install for |
| `PI_SKIP_SYSTEMD=1` | install | The one way out of the service step: copy the systemd units without enabling them. The install itself makes the `harness` space; the guard only repairs it after a reboot, so with this set a reboot leaves it unrepaired |
| `PI_SKIP_SERVICES=1` | install | The same switch under a name that is honest everywhere. Same effect, and the skip line names whichever variable you set |
| `PI_ENABLE_SERVICES=1` | install | Accepted, and no longer needed: the systemd units install by default. Kept so a script written against the old opt-in flag keeps working — it changes nothing |
| `PI_ALLOW_MISSING_PI=1` | both | Skip pi entirely — no question, no install — and carry on with one `== pi binary: PI_ALLOW_MISSING_PI=1 — config only` line. **CI only**: it exists so a runner with no `pi` can prove the config wires up. On a machine you are setting up, let the installer install pi instead |
| `PI_DRY_RUN=1` | install | The same as `--dry-run`. `setup.mjs` reads the flag and sets this for the engine it calls |
| `PI_PLATFORM` | both | Override the OS plan the installer reads; a real install reads the platform it runs on |
| `PI_SKILLS=a b` | install | The skills to copy, space- or comma-separated. `setup.mjs` sets it from your answers |
| `PI_EXTENSIONS=a.ts b.ts` | install | Same, for extensions |
| `HERDR_MODS` | install | Where the Herdr mods go, default `~/.config/herdr-app/mods` |
| `PI_GUARD_HERDR_APP` | guard, space | The absolute `herdr-app` to use, read before `PATH`. The service starts the guard with no useful `PATH`, and `bin/space` reads the same variable so one environment points every tool at one app — which is also how a test names a stub and makes the real app unreachable |
| `PI_LOCAL_MODEL` | setup | The ollama model the `local_llm` tool uses, default `qwen3.8:27b` |
| `DEEPSEEK_API_KEY`, `TYPESAFE_API_KEY` | setup | A key in the environment is used instead of the prompt; neither is ever printed |
| `PI_BIN`, `PI_BARE` | the shell wrapper | Which `pi` binary the wrapper runs, and `PI_BARE=1` for one unsandboxed session |

## What lands where

| What | Path |
|---|---|
| agent config, skills, extensions | `~/.pi/agent/` — `settings.json`, `models.json`, `i-have-adhd.json`, `keybindings.json`, `package.json`, `skills/`, `extensions/` (with `lib/` and `__tests__/`), `dictation/` |
| the rule set | `~/.pi/agent/AGENTS.md`, written from your rule answers; an existing one is never overwritten unless you say yes |
| sandbox and scripts | `~/.pi/sandbox/`, `~/.pi/scripts/` — `AGENTS.md` and the skills name these by absolute path |
| answer record | `~/.pi/state/setup.json` |
| global git hooks | `~/.pi/git-hooks/`, plus `core.hooksPath` pointing at it and an `init.templateDir` layer at `~/.git-templates` |
| global gitignore | `~/.pi/gitignore_global`, plus `core.excludesFile` pointing at it |
| bin entries | `~/.local/bin/` — `git-vuln-scan` (copied), `herdr-app`, and this checkout's own tools `pisandbox`, `pi-bare`, `pi-nonet`, `jev`, `delegate`, `guard`, `local-run`, `preflight`, `pr-ready`, `publish`, `space` (linked) |
| `pi` itself, sandboxed | a `pi()` wrapper block, marked `# >>> pi sandbox >>>`, in `~/.bashrc` and `~/.zshrc` |
| Herdr mods and menu row | `~/.config/herdr-app/mods/`, `~/.config/herdr-app/programs.json` — the config directory is created when herdr-app has not run yet, so a fresh install gets its mods and menu row before the app's first launch; an existing `programs.json` is left alone and the line says what to add by hand |
| `herdr-app` | `~/.local/share/herdr-app/herdr-app` (`$XDG_DATA_HOME` when set) — then a bin entry |
| the durable key | `~/.config/herdr-app/keys.json` — `alt-shift-n` opens the durable mod's New form as an overlay (`mod.open` with `{"name": "durable"}`): the name, the project, the clone toggle and the refusals, with no argv to resolve. A `keys.json` that still carries the older binding (`terminal.open` running `space new`) is moved to the form and says so. Added only to a `keys.json` that is already there: Herdr rewrites only a file whose bytes are one of its own releases, so a key map written before the app's first start would be the whole file and every other shortcut would go. A machine whose app has never run says so, and the next install adds the key |
| the harness space | `~/.pi/state/spaces/harness/space.json` — `bin/space new --name harness --project ~/.pi --kind harness`, once: a record that is already there is left byte for byte, and without `herdr-app` on PATH the step prints the command to run by hand. It opens the space with `--focus false`, so an install never moves the person's view |
| services | `~/.config/systemd/user/` — installed and started by default, so a space a reboot forgets is repaired. `PI_SKIP_SYSTEMD=1` is the one way out |

Nothing here touches `~/.pi/agent/auth.json`, sessions, `models-store.json`, or a
file you may have edited in place.

### Make a durable space

Press `alt-shift-n` in Herdr: the durable mod's New form opens as an overlay and asks
the three questions — name, folder, create it? — and writes the record the guard reopens
after a reboot. From a shell, the same thing is `space new <name>`.

The form runs `space` itself. When no `space` is there the form says which
paths it looked at instead of failing on a path.

The `+` beside the spaces is not that. It is Herdr's own `space.new`: it opens a
space with no record, so the guard does not keep it and a reboot takes it.

## Notifications

`bin/notify` posts one line to a Discord webhook when you call it. The desktop notification
already covers the machine you are sitting at; this is the one that reaches a phone.

The webhook is a secret, so it lives outside git and outside the transcript:

```bash
~/.pi/bin/notify --set      # asks with the echo off; prints only the path, never the URL
~/.pi/bin/notify --test     # prints "ok: 204", or "failed: <status>" — never the body
~/.pi/bin/notify --dry-run "π klaar" "harness · pi"   # the JSON payload, sent nowhere
~/.pi/bin/notify "title" "body"                        # post one line
```

The URL goes to `~/.pi/state/notify.json` (mode 600, and `state/` is already in the
repo's `.gitignore`). It is read from `PI_NOTIFY_WEBHOOK` first, then that file, then
`~/.pi/state/notify.webhook` (one line, no JSON). Any
`https://discord.com/api/webhooks/…` in a message, a log line or `--dry-run` output is
replaced by `<webhook-redacted>` before it is printed.

The channel is the Boss's: each space's Boss is the one voice there, a worker reports to its Boss
instead, and `bin/notify --force` is how a person proves a webhook from a worker's shell.

A machine with no webhook is silent, not broken: `notify` writes `skipped: no webhook` to
`~/.pi/state/notify.log` and exits 0, and a failed post is `failed` in that log with the
status. Nothing an extension spawns can end a turn in an error.

## Linux specifics

| | Linux |
|---|---|
| sandbox | bubblewrap: `pi` runs under `~/.pi/sandbox/pi-sandbox.sh` |
| bin entries | symlinks in `~/.local/bin/` |
| `herdr-app` | `curl … install.sh \| sh` |
| guard service | systemd user unit, `enable --now` then `restart` when a user manager answers |
| weekly timers (`pi-evals`, `pi-retro`) | systemd timers, enabled |
| shell rc files updated | `~/.bashrc`, `~/.zshrc` |
| `core.hooksPath` spelling | `~/.pi/git-hooks` |

`~/.local/bin` is where the bin entries land. Many distros do not have it on
`PATH` already — check `echo $PATH` and add it if needed.

## Second run, and switching things off

A second run changes nothing: every copy compares content first, `git config` is
read before it is written, and the wrapper block is spliced in place. The engine
prints `== done — N change(s) written`, and a run over an untouched install prints
`0`.

```bash
# assert that, rather than trust it, into a throwaway HOME:
export H=$(mktemp -d)
HOME=$H PI_SKIP_NETWORK=1 PI_ALLOW_MISSING_PI=1 PI_SKIP_PREREQS=1 node setup.mjs -y --no-keys --no-apt --no-verify
HOME=$H node scripts/verify-install.mjs --home "$H" --snapshot /tmp/before.json
HOME=$H PI_SKIP_NETWORK=1 PI_ALLOW_MISSING_PI=1 PI_SKIP_PREREQS=1 node setup.mjs -y --no-keys --no-apt --no-verify
HOME=$H node scripts/verify-install.mjs --home "$H" --snapshot /tmp/before.json   # fails if one byte moved
```

Dropping and re-adding later:

| To | Do |
|---|---|
| drop a skill | remove its directory under `~/.pi/agent/skills/` — the installer copies the ones you picked and never deletes; the answer stays in `state/setup.json` |
| drop an extension | remove `~/.pi/agent/extensions/<name>.ts` |
| add a skill or extension back | `./setup.sh --extensions=<name> --no-keys --no-apt --no-verify`, or `./setup.sh --reask` and answer again |
| change the rule set | `./setup.sh --rules=drop:3,4` (applies immediately when no `AGENTS.md` conflict is pending) or `./setup.sh --reask` |
| refresh the hook wrappers without a full install | `bash ~/.pi/git-hooks/install-hooks.sh` — writes the 15 wrappers and sets both git paths |
| see every answer you gave | `cat ~/.pi/state/setup.json` |

Switching services off (the exact lines, as the installer prints them — one row
per unit it copied; the two timer services have no `[Install]` section, so they
are named as comments and stopped by their timers):

```bash
systemctl --user disable herdr-resume.service
systemctl --user disable --now pi-evals.timer
systemctl --user disable --now pi-retro.timer
systemctl --user disable --now pi-guard.service
# pi-evals.service: started by its timer — nothing to disable
# pi-retro.service: started by its timer — nothing to disable
```

The systemd step copies every unit in this repo's `systemd/` directory, because it
reads that directory instead of a list: the guard's
`pi-guard.service` (the supervisor, `%h/.pi/bin/guard`),
`pi-evals.timer` with its
`pi-evals.service`, `pi-retro.timer` with its `pi-retro.service`, and
`herdr-resume.service`. The timers are enabled `--now`, `herdr-resume.service`
without `--now` (it runs at the next login), and the two timer services are
copied but not enabled — they carry no `[Install]` section, and their timer's
`Unit=` line is what starts them. The guard unit is enabled at login and
restarted by the install, so the supervisor in `~/.pi/bin/guard` is what runs
next. Nothing is left for you to run by hand after an
install: `systemctl --user list-timers` shows both timers with a next run.

That service installs **and starts** by default, and `PI_SKIP_SYSTEMD=1` is the
one way out. The space itself is the installer's, not the guard's:
`bin/space new --name harness` runs before the service step, so it is there on a
machine where no unit was enabled, and the guard's job is to repair it after a
reboot. See [Herdr opens with no `harness` space](#herdr-opens-with-no-harness-space).

Removing an install without touching sessions or keys: `make uninstall` unsets
`core.hooksPath`, `core.excludesFile` and `init.templateDir`; the files it names
in its closing line are yours to remove by hand if you mean it. The clone at
`~/.pi` holds `AGENTS.md`, your keys and the state file, so remove it last and
only if you mean it. Sessions (`~/.pi/agent/sessions`), `auth.json` and the key
files are never touched by any installer step. For the safe per-file procedure,
read [docs/recover-linux.md](recover-linux.md).

## Troubleshooting

**`node` missing, or the wrong major.** `node -v` prints nothing or a number below
24. Both engines install a missing node first now, so this is the case the
install could not fix: no package manager answered, or the shell still holds a
`PATH` from before. `setup.mjs` stops with
`git is not on PATH — install it, reopen the shell, and re-run` when git is still
missing after the step, and warns `node v22.x is older than 24; pi 1.5.x expects
24 or 26` and continues when the major is only old. Fix: install Node 24
(`mise use -g node@24`, or your package manager), reopen the shell, re-run. The
number comes from `mise.toml`, not from this page.

**The prerequisites step is about to run `sudo`.** That is `apt-get`, `dnf` or
`pacman`, and the line above it says so before it happens — it is the only prompt
in the step that is not the OS asking for a password. `--skip-prereqs` (or
`PI_SKIP_PREREQS=1`) turns the whole step into skip lines and installs nothing.

**`pi` not found.** The installer installs it for you: when no `pi` is on PATH it
runs `npm install -g --ignore-scripts @earendil-works/pi-coding-agent` in the
preflight, before the first file is written, and continues. A pi installed under
pnpm (`~/.local/share/pnpm/bin/pi`) is found on disk and put on `PATH` for the
rest of the run — nothing to fix.

The one case it cannot handle is a machine with neither `pi` nor `npm`, because
Node is the thing that would have installed it. The run stops before anything is
written and names the command:

```
!! no pi on PATH and no npm to install it with — Node (npm ships with it) is a prerequisite — nothing written yet
   sudo apt-get install -y nodejs npm   (dnf/pacman one-liners in docs/install.md), then reopen the shell
   then re-run this installer: npm install -g --ignore-scripts @earendil-works/pi-coding-agent
```

Fix: install Node 24 from [Prerequisites](#prerequisites), reopen the shell,
re-run. To deliberately install without pi — a config-only box, a CI runner —
pass `--no-install-pi` (or set `PI_ALLOW_MISSING_PI=1` where nobody can answer a
prompt): the rest of the install runs and `pi` stays missing.

**herdr-app download skipped.** With `PI_SKIP_NETWORK=1`, or on a machine with no
`curl`/no network, the step prints its platform, the path it looks at, whether
that path exists and why it did not run — for example
`== command  : not run — PI_SKIP_NETWORK=1 — the vendor installer was not downloaded`
and then `== !! not installed — run: curl -fsSL https://releases.herdr.dev/app/install.sh | sh` —
and continues without a bin entry. Fix: re-run without `PI_SKIP_NETWORK`, or run
that paste-able line. Every other step still runs.

**A read-only `~/.git-templates` line from `git-hooks/install-hooks.sh`.** Inside
the sandbox `$HOME` is read-only except the paths the launcher binds, so the hook
installer's template write fails and prints something like
`mkdir: cannot create directory '…/.git-templates/hooks': Permission denied`.
Nothing to fix: `install.mjs` sets `core.hooksPath` and `init.templateDir` itself
from node, after that script and whether it succeeded or not, and prints
`== git hooks active : ~/.pi/git-hooks`. What did not happen is the write of the
15 wrapper files into `~/.pi/git-hooks` and `~/.git-templates/hooks` — re-run
`./install.sh` from a host shell to refresh those. Until then `git init` gets no
hook template; the verification block shows the key as
`init.templateDir=~/.git-templates`, not `MISSING`.

**No systemd user manager.** In a container or on a bare TTY the unit files are
copied but nothing is enabled, and the installer prints
`== enable: no systemd user session — start it, then: systemctl --user enable --now pi-evals.timer pi-retro.timer && systemctl --user enable herdr-resume.service`.
Fix: after logging into a real user session, run exactly those lines. The five unit
files are already in `~/.config/systemd/user/`, so nothing else has to be copied.

**Herdr opens with no `harness` space.** The space is not the app's to create:
the install makes it with `bin/space new --name harness --project ~/.pi --kind
harness`, and `bin/guard` only repairs it — from the systemd user unit that the
installer starts before it finishes. The record is the proof:
`~/.pi/state/spaces/harness/space.json`, with `"kind": "harness"` and `project`
`~/.pi`. When the installer could not open it — no `herdr-app` on `PATH`, or the
app refused — the transcript prints the `bin/space new` line to run by hand, and
that is the fix. When the record is there and the window is not, the installer
says `== guard: registered and started, but no harness space appeared` and these
commands are the whole diagnosis:

```bash
tail -n 20 ~/.pi/state/guard.log                      # what the guard itself did
herdr-app ls                                          # does the app show the space?
```

Two causes come before that, in the order they happen; each prints its own
line in the install transcript:

1. **The space was never made.** No `herdr-app` on `PATH` during the install (a
   headless run, or before the app is there). The transcript says
   `== space harness: herdr-app is not on PATH — no space opened` and gives the
   command: `~/.pi/bin/space new --name harness --project ~/.pi --kind harness`.
   Install `herdr-app`, re-run, and the space is made; the by-hand line then
   works as printed.
2. **The service step was turned off.** `PI_SKIP_SYSTEMD=1` (or
   `PI_SKIP_SERVICES=1`) was in the environment, and the transcript says the
   guard service step was skipped. Re-run without it. The space is still there;
   nothing repairs it after a reboot.

Start it once by hand until the service is back. It runs in the foreground and
polls, so give it its own terminal:

```bash
"$HOME/.pi/bin/guard"
```

Once it runs, the space comes back within one poll, and
`~/.pi/state/guard.log` has one line per action it took.

## Secrets

Two files hold keys, both written by `setup.mjs` at mode 600, both under
`~/.pi/agent/`:

| File | Holds | Read by |
|---|---|---|
| `deepseek.key` | the DeepSeek API key, one line | `models.json`, with a `!command` (below) |
| `env.secret` | `TYPESAFE_API_KEY=…` for jev | the shell / pi environment, exported at load |

A key is asked for with the terminal echo off, never printed, never logged, and
written only to its own file. `--no-keys` skips both questions; an existing file is
left alone unless you pass `--force-key`.

### How the key reaches pi

`agent/models.json` carries pi's `!command` form as the `deepseek` `apiKey` — not a
tracked path, and not a variable somebody has to export first:

```json
"apiKey": "!node -e \"…reads PI_CODING_AGENT_DIR/deepseek.key, else ~/.pi/agent/deepseek.key…\""
```

pi runs a `!command` through `sh -c`, so the command is a node one-liner with
nothing the shell reads as syntax, and node is present by then because pi is a
node program. It reads `$PI_CODING_AGENT_DIR/deepseek.key`
when that variable is set, and `~/.pi/agent/deepseek.key` otherwise: the same file
the wizard writes, with no export and nothing substituted at install time. A key
therefore never lands in the clone — `models.json` is a committed file.

One command says whether the key is where `models.json` looks. It prints `sk-`
when it is, nothing when it is not, and never the key:

```bash
node -e "const f=require('fs'),p=require('path');process.stdout.write(f.readFileSync(p.join(process.env.PI_CODING_AGENT_DIR||p.join(require('os').homedir(),'.pi','agent'),'deepseek.key'),'utf8').trim().slice(0,3)+'\n')"
```

`install.mjs` and `setup.mjs` print the same verdict as one line
(`deepseek key: present, models.json reads it`), and `setup.mjs` runs that command
the way pi runs it before saying so. When the line says `MISSING` or
`cannot read it`, `./setup.sh` is the fix; when the file exists and the line is
still wrong, `./install.sh` copies this repo's `models.json` over the installed
one.

Neither file can be committed: the repo's `.gitignore` names them, and the global
gitignore the installer sets (`*.key`, `.env*`, `secrets.*`) catches them in every
other repo on the machine. The clone you install from never receives a key — the
installer copies files out of it into `~/.pi`, never the other way.

A leaked key is rotated, not deleted: revoke it at the provider, write the new one
(`./setup.sh --force-key`, or edit the file), and treat anything the old key
reached as exposed. Keys do not belong in a commit, a log, an issue, a screenshot
or a chat message, and `git log -S` on the old value tells you whether one ever
did.
