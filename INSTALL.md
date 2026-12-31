# Install pi on a bare machine

One command. `setup.sh` installs its own prerequisites — Node 24, the major
`.node-version` pins and `mise.toml` writes, and npm — through apt-get, dnf,
pacman or mise, announcing each command before it runs, then hands over to the
questions. `git` is the one thing you install by hand: nothing clones without
it. `gh` is optional: the installer uses it when it is authenticated, and
otherwise clones over https. SSH is the last resort and needs a key; the repo is
public, so nothing here asks for one. `herdr-app` is downloaded by the installer
unless you set `PI_SKIP_NETWORK=1`.

## 1. git, before the clone

Everything else the installer fetches. `git` it cannot: the clone is the first
command, so `git --version` answering a version is the whole check.

```bash
sudo apt-get install -y git   # Debian, Ubuntu; dnf or pacman otherwise
git --version
```

`git` missing is a prerequisite that did not run: reopen the shell and check
`git --version` again before cloning.

## 2. Clone, then run the installer

In bash or zsh, from the clone:

```bash
git clone https://github.com/mjmeijerman/pi.git ~/.pi && cd ~/.pi && ./setup.sh
```

Have `gh` logged in? `gh repo clone mjmeijerman/pi ~/.pi` does the same clone,
then run the same `cd` and setup command.

The long form — every question, flags, troubleshooting, secrets — is
[docs/install.md](docs/install.md). Repairing and verifying an existing Linux
install by hand is [docs/recover-linux.md](docs/recover-linux.md).

## What happens next

Every question has a default, and `-y` takes all of them:

1. **prerequisites** — git, node, npm: whatever is missing is installed with the
   OS package manager, each command printed before it runs. No question, and no
   file written; `--skip-prereqs` (or `PI_SKIP_PREREQS=1`) turns it into skip lines
2. **pi** — `install pi with npm?`, asked only when no `pi` is on PATH, with
   the exact npm line as the sub-line — default **yes**
3. **system packages** with `sudo apt-get` — default **no**
4. **skills**, one per skill in `agent/skills/` — default **keep**
5. **extensions**, one per `agent/extensions/*.ts` — default **keep**
6. **agent rules**, shown as `rule 4 of 17` and grouped in the 7 sections of
   `agent/AGENTS.md` — default **keep**; the installed `AGENTS.md` is written from
   your answers
7. **keys**, typed with the terminal echo off: the DeepSeek key, then
   `TYPESAFE_API_KEY` for jev — empty skips, `--no-keys` never asks
8. **optional extras**: the local model (~17 GB) and the dictation venv
   (~2.5 GB) — default **no**

It then installs (pi included, when it was missing), reconciles the pi packages
declared in `settings.json`, and prints a verification block (skills, extensions,
rules, hooks, sandbox, key). Worth reading once:

```bash
node --version   # v24.x
npm --version
```

`--no-install-pi` skips pi and carries on without it; `node setup.mjs --help`
prints every flag.
