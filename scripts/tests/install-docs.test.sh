#!/bin/bash
# The install instructions have to fail on a command a reader cannot paste.
#
# Why these exist: the first real Windows install failed twice, and both failures
# were the docs' fault. `INSTALL.md` said "you need git, and Node at the version
# in .node-version" — a file that does not exist until after the clone — and the
# Linux/macOS block carries `&&`, which Windows PowerShell 5.1 rejects with
# `the token && is not a valid statement separator`. A third failure was one step
# behind them: PowerShell resolves `npm` to `npm.ps1`, and the default
# `Restricted` execution policy refuses to run it. Then the next wall: `winget`
# wrote the machine PATH, the shell held the block Explorer copied before it, and
# `git --version` said `not recognized` — so `docs/install.md` has to carry that
# symptom and the `SetEnvironmentVariable` repair, both.
#
# Same shape as doc-facts.test.sh: every case plants the two documents it argues
# about in a throwaway tree, runs the real check against it with --root, and the
# last case runs it against this checkout so the guard cannot drift away from the
# docs without a red test.
#
# Cheap on purpose: no network, no model, no node. Run it by hand, or through
# `make scripts-test`.
set -uo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT

PASS_N=0
FAIL_N=0
CASE_N=0
CASE=""
OUT=""
ERR=""
STATUS=0

pass() { PASS_N=$((PASS_N + 1)); printf 'ok   %s: %s\n' "$CASE" "$1"; }
fail() {
	FAIL_N=$((FAIL_N + 1))
	printf 'FAIL %s: %s\n' "$CASE" "$1"
	shift
	while [ "$#" -gt 0 ]; do printf '       %s\n' "$1"; shift; done
}

case_start() {
	CASE_N=$((CASE_N + 1))
	CASE=$1
	DIR="$WORK/case$CASE_N"
	mkdir -p "$DIR/root/docs"
	OUT=""
	ERR=""
	STATUS=0
}

run() {
	OUT="$("$@" 2>"$DIR/stderr")"
	STATUS=$?
	ERR="$(cat "$DIR/stderr")"
}

doc() { # path, then the text on stdin
	mkdir -p "$DIR/root/$(dirname "$1")"
	cat >"$DIR/root/$1"
}

# good — both documents as they are supposed to look, so a case can plant exactly
# one fault and blame it. Everything the check asks for is here once: a Windows
# section before the clone, winget, the policy line, a check block with npm.cmd.
good() {
	doc INSTALL.md <<'DOC'
# Install pi on a bare machine

## 1. git and Node 24, before the clone

### Windows, in PowerShell

`winget` is on Windows 10 1809+ and on 11. This is not the bash block.

```powershell
winget install --id Git.Git -e --source winget
winget install --id OpenJS.NodeJS.LTS -e
Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy RemoteSigned
git --version
node --version
npm.cmd --version
where.exe git node
```

`node --version` has to print `v24.x`. Node ships `npm` as `npm.ps1`, and
`running scripts is disabled on this system` is the policy refusing it.

### macOS, in Terminal

```bash
xcode-select --install
git --version
node --version
npm --version
```

## 2. Clone, then run the installer

macOS and Linux — bash or zsh, not PowerShell:

```bash
git clone https://github.com/x/pi.git ~/.pi && cd ~/.pi && ./setup.sh
```

Windows — PowerShell, one command per line:

```powershell
git clone https://github.com/x/pi.git $env:USERPROFILE\.pi
cd $env:USERPROFILE\.pi
node setup.mjs
```
DOC
	doc docs/install.md <<'DOC'
# Install reference

## Prerequisites, per OS

macOS and Linux, in bash or zsh:

```bash
git --version && node --version
```

## Troubleshooting

**`git` is not recognized, right after installing it (Windows).** The install
landed; the shell holds the PATH Explorer copied before it.

```powershell
$u = [Environment]::GetEnvironmentVariable('Path','User'); [Environment]::SetEnvironmentVariable('Path', "$u;C:\Program Files\Git\cmd", 'User')
```

## Sandboxing on Windows

WSL2 runs a real Linux kernel and the same bubblewrap sandbox as Linux.

```powershell
wsl --install -d Ubuntu
```
DOC
}

check() { run bash "$ROOT_DIR/scripts/harness-check.sh" --root "$DIR/root" --verify-install-docs; }

expect_fail_with() { # needle...
	local needle
	if [ "$STATUS" -eq 0 ]; then
		fail "expected a non-zero exit, got 0" "output: ${OUT:-<empty>}"
		return 1
	fi
	for needle in "$@"; do
		if ! grep -qF -- "$needle" <<<"$OUT"; then
			fail "the report does not say '$needle'" "${OUT:-<empty>}"
			return 1
		fi
	done
	pass "exit $STATUS, and the report names the fault"
}

expect_pass_with() { # needle...
	local needle
	if [ "$STATUS" -ne 0 ]; then
		fail "expected exit 0, got $STATUS" "${OUT:-<empty>}" "${ERR:-<empty>}"
		return 1
	fi
	for needle in "$@"; do
		if ! grep -qF -- "$needle" <<<"$OUT"; then
			fail "the report does not say '$needle'" "${OUT:-<empty>}"
			return 1
		fi
	done
	pass "exit 0, and the report says why"
}

# ------------------------------------ the baseline fixture is actually clean ---
case_start "the shape the check asks for passes, so a failure below is the planted fault"
good
check
expect_pass_with 'PASS install-docs' 'every powershell block is pasteable'

# --------------------------------------------------- && in a powershell block --
case_start "a powershell block that joins commands with && is a FAIL, with the line"
good
doc INSTALL.md <<'DOC'
# Install pi on a bare machine

### Windows, in PowerShell

```powershell
winget install --id Git.Git -e --source winget
Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy RemoteSigned
git clone https://github.com/x/pi.git $env:USERPROFILE\.pi && cd $env:USERPROFILE\.pi
npm.cmd --version
where.exe git node
```

## Clone

```powershell
git clone https://github.com/x/pi.git $env:USERPROFILE\.pi
```
DOC
check
expect_fail_with 'FAIL install-docs' 'INSTALL.md:8' 'joins commands with &&'

case_start "the reference doc is held to the same rule, not just the quick start"
good
doc docs/install.md <<'DOC'
# Install reference

```powershell
winget install --id Git.Git -e --source winget && node --version
```
DOC
check
expect_fail_with 'FAIL install-docs' 'docs/install.md:4' 'joins commands with &&'

# ----------------------------------- && in a bash block is correct, not a fault --
case_start "a bash block keeps && — that is how the Linux and macOS clone is written"
good
check
expect_pass_with 'PASS install-docs'

# --------------------------------------------- a missing Windows prerequisite --
case_start "INSTALL.md with no Windows section fails: a Windows reader brings Node or leaves"
good
doc INSTALL.md <<'DOC'
# Install pi on a bare machine

You need `git` and Node at the version in `.node-version`.

## Clone

```bash
git clone https://github.com/x/pi.git ~/.pi && cd ~/.pi && ./setup.sh
```
DOC
check
expect_fail_with 'FAIL install-docs' 'no Windows section'

case_start "a Windows section that is not a PowerShell section fails: prose is not a command"
good
doc INSTALL.md <<'DOC'
# Install pi on a bare machine

### Windows notes

Install git, Node and set the execution policy first.

## Clone

```powershell
git clone https://github.com/x/pi.git $env:USERPROFILE\.pi
```
DOC
check
expect_fail_with 'FAIL install-docs' 'no Windows section'

case_start "a Windows section after the clone fails: pre-clone facts are unreadable pre-clone"
good
doc INSTALL.md <<'DOC'
# Install pi on a bare machine

## 1. Clone

```powershell
git clone https://github.com/x/pi.git $env:USERPROFILE\.pi
```

## 2. Windows, in PowerShell

```powershell
winget install --id Git.Git -e --source winget
Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy RemoteSigned
npm.cmd --version
where.exe git node
```
DOC
check
expect_fail_with 'FAIL install-docs' 'after the clone'

case_start "a Windows section with no Set-ExecutionPolicy line fails"
good
doc INSTALL.md <<'DOC'
# Install pi on a bare machine

### Windows, in PowerShell

```powershell
winget install --id Git.Git -e --source winget
npm.cmd --version
where.exe git node
```

## Clone

```powershell
git clone https://github.com/x/pi.git $env:USERPROFILE\.pi
```
DOC
check
expect_fail_with 'FAIL install-docs' 'Set-ExecutionPolicy'

# ------------------------------------- npm without the .cmd form on Windows ---
case_start "npm in a powershell block without .cmd fails: that is npm.ps1, and the policy blocks it"
good
doc INSTALL.md <<'DOC'
# Install pi on a bare machine

### Windows, in PowerShell

```powershell
winget install --id Git.Git -e --source winget
Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy RemoteSigned
npm install -g --ignore-scripts @earendil-works/pi-coding-agent
npm.cmd --version
where.exe git node
```

## Clone

```powershell
git clone https://github.com/x/pi.git $env:USERPROFILE\.pi
```
DOC
check
expect_fail_with 'FAIL install-docs' 'npm in a Windows context' 'npm install -g'

case_start "npm install in Windows prose fails too, not only in a fenced block"
good
doc INSTALL.md <<'DOC'
# Install pi on a bare machine

### Windows, in PowerShell

On Windows, run npm install -g @earendil-works/pi-coding-agent before setup.

```powershell
winget install --id Git.Git -e --source winget
Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy RemoteSigned
npm.cmd --version
where.exe git node
```

## Clone

```powershell
git clone https://github.com/x/pi.git $env:USERPROFILE\.pi
```
DOC
check
expect_fail_with 'FAIL install-docs' 'npm in a Windows context'

case_start "naming npm.ps1 as the symptom is not a fault — that is the sentence that explains it"
good
check
expect_pass_with 'PASS install-docs'

# ----------------------------------- the Windows PATH entry cannot be deleted --
case_start "a troubleshooting entry without the symptom is a FAIL: the fix has no name"
good
doc docs/install.md <<'DOC'
# Install reference

## Troubleshooting

**`git` is not found on Windows.** Append to the user PATH and sign out.

```powershell
$u = [Environment]::GetEnvironmentVariable('Path','User'); [Environment]::SetEnvironmentVariable('Path', "$u;C:\Program Files\Git\cmd", 'User')
```
DOC
check
expect_fail_with 'FAIL install-docs' "'git is not recognized' + 'SetEnvironmentVariable' pair"

case_start "a troubleshooting entry without the repair is a FAIL: the symptom has no fix"
good
doc docs/install.md <<'DOC'
# Install reference

## Troubleshooting

**`git` is not recognized on Windows.** The shell holds the PATH Explorer copied
before the install; open a new window from the Start menu.

```powershell
git --version
```
DOC
check
expect_fail_with 'FAIL install-docs' "'git is not recognized' + 'SetEnvironmentVariable' pair"

# ------------------------------------------------- the WSL sandbox section ---
# The one line a Windows reader got was "sandbox unavailable", which is true and
# useless: it named no path with a real kernel under it. The heading and the
# command are planted separately, because each half alone leaves the reader
# without the thing they need — a section that says "use WSL2" and no command, or
# a command with no section to find it in.
case_start "deleting the 'Sandboxing on Windows' heading is a FAIL, even with the command left behind"
good
doc docs/install.md <<'DOC'
# Install reference

## Prerequisites, per OS

```bash
wsl --install -d Ubuntu
```

## Troubleshooting

**`git` is not recognized, right after installing it (Windows).** The install
landed; the shell holds the PATH Explorer copied before it.

```powershell
$u = [Environment]::GetEnvironmentVariable('Path','User'); [Environment]::SetEnvironmentVariable('Path', "$u;C:\Program Files\Git\cmd", 'User')
```
DOC
check
expect_fail_with 'FAIL install-docs' "no 'Sandboxing on Windows' heading"

case_start "deleting 'wsl --install' from that section is a FAIL: the recommended path loses its first command"
good
doc docs/install.md <<'DOC'
# Install reference

## Troubleshooting

**`git` is not recognized, right after installing it (Windows).** The install
landed; the shell holds the PATH Explorer copied before it.

```powershell
$u = [Environment]::GetEnvironmentVariable('Path','User'); [Environment]::SetEnvironmentVariable('Path', "$u;C:\Program Files\Git\cmd", 'User')
```

## Sandboxing on Windows

WSL2 runs a real Linux kernel and the same bubblewrap sandbox as Linux.
DOC
check
expect_fail_with 'FAIL install-docs' "no 'wsl --install' line"

# --------------------------------------------------- the real tree stays green --
case_start "this checkout passes the check, so the guard and the docs agree"
run bash "$ROOT_DIR/scripts/harness-check.sh" --root "$ROOT_DIR" --verify-install-docs
expect_pass_with 'PASS install-docs'

# ------------------------------------ recover-linux B3/N3 procedure fixtures ---
# These cases execute the shell procedures docs/recover-linux.md publishes (the
# marked `recover-linux` blocks) against throwaway HOME trees. The guide's own
# code runs, so a regression to an unsafe B3/N3 procedure fails here: a marker
# trusted as unchanged, a staged wrapper edit missed, the wrong template target
# checked, a read error taken as absence, an append without a verified per-file
# backup, or a backup shared between Bash and Zsh. No text parser is involved.
recover_block() { # name -> print the marked shell block from the guide
	awk -v name="$1" '
		$0 == "# >>> recover-linux " name " >>>" { open = 1; next }
		$0 == "# <<< recover-linux " name " <<<" { open = 0; next }
		open { print }
	' "$ROOT_DIR/docs/recover-linux.md"
}

load_recover_block() { # name
	local block
	block="$(recover_block "$1")"
	if [ -z "$block" ]; then
		fail "docs/recover-linux.md has no '# >>> recover-linux $1 >>>' block"
		CASE_OK=0
		return 1
	fi
	eval "$block"
}

RECOVER_HOOKS="applypatch-msg pre-applypatch post-applypatch pre-commit prepare-commit-msg commit-msg post-commit pre-rebase post-checkout post-merge pre-push post-rewrite sendemail-validate pre-auto-gc post-index-change"
GIT_REAL="$(command -v git)"

fixture_git() { # git with only the throwaway HOME's configuration
	HOME="$H" XDG_CONFIG_HOME="$H/.config" GIT_CONFIG_NOSYSTEM=1 "$GIT_REAL" "$@"
}

hooks_fixture() { # committed fake ~/.pi checkout, empty template target, stub installer
	H="$DIR/home"
	BIN="$DIR/bin"
	CASE_OK=1
	EXTRA_PATH=""
	TEST_TEMPLATE_DIR=""
	TEST_HOOKS_DIR=""
	rm -rf "$H" "$BIN"
	mkdir -p "$H/.pi/git-hooks" "$H/.git-templates/hooks" "$BIN"
	local h
	for h in $RECOVER_HOOKS; do
		cp "$ROOT_DIR/git-hooks/$h" "$H/.pi/git-hooks/$h"
	done
	cat >"$H/.pi/git-hooks/install-hooks.sh" <<'STUB'
#!/bin/bash
printf 'ran\n' >>"$HOME/installer-ran"
STUB
	chmod +x "$H/.pi/git-hooks/install-hooks.sh"
	fixture_git -C "$H/.pi" init -q --template=
	fixture_git -C "$H/.pi" -c user.email=fixture@example.invalid -c user.name=fixture add git-hooks
	fixture_git -C "$H/.pi" -c user.email=fixture@example.invalid -c user.name=fixture -c core.hooksPath=/dev/null commit -q -m fixture
}

rc_fixture() { # one isolated ~/.bashrc and ~/.zshrc
	H="$DIR/home"
	BIN="$DIR/bin"
	CASE_OK=1
	EXTRA_PATH=""
	TEST_TEMPLATE_DIR=""
	TEST_HOOKS_DIR=""
	rm -rf "$H" "$BIN"
	mkdir -p "$H" "$BIN"
	printf 'export BASH_MARKER=1\n' >"$H/.bashrc"
	printf 'export ZSH_MARKER=1\n' >"$H/.zshrc"
}

run_in_home() { # home_dir, command... — runs in a subshell with that HOME only
	local h=$1
	shift
	OUT="$(
		unset GIT_TEMPLATE_DIR PI_GIT_HOOKS_DIR
		[ -n "$EXTRA_PATH" ] && export PATH="$EXTRA_PATH:$PATH"
		[ -n "$TEST_TEMPLATE_DIR" ] && export GIT_TEMPLATE_DIR="$TEST_TEMPLATE_DIR"
		[ -n "$TEST_HOOKS_DIR" ] && export PI_GIT_HOOKS_DIR="$TEST_HOOKS_DIR"
		export HOME="$h" XDG_CONFIG_HOME="$h/.config" GIT_CONFIG_NOSYSTEM=1
		"$@" 2>"$DIR/stderr"
	)"
	STATUS=$?
	ERR="$(cat "$DIR/stderr")"
}

case_refused() { # needle... — non-zero exit whose message names the fault
	local needle
	if [ "$STATUS" -eq 0 ]; then
		fail "expected a refusal, got exit 0" "stdout: ${OUT:-<empty>}" "stderr: ${ERR:-<empty>}"
		CASE_OK=0
		return 1
	fi
	for needle in "$@"; do
		if ! grep -qF -- "$needle" <<<"$OUT $ERR"; then
			fail "the refusal does not name '$needle'" "stdout: ${OUT:-<empty>}" "stderr: ${ERR:-<empty>}"
			CASE_OK=0
			return 1
		fi
	done
	return 0
}

case_succeeded() { # needle... — exit 0 whose output says the expected thing
	local needle
	if [ "$STATUS" -ne 0 ]; then
		fail "expected exit 0, got $STATUS" "stdout: ${OUT:-<empty>}" "stderr: ${ERR:-<empty>}"
		CASE_OK=0
		return 1
	fi
	for needle in "$@"; do
		if ! grep -qF -- "$needle" <<<"$OUT $ERR"; then
			fail "the output does not say '$needle'" "stdout: ${OUT:-<empty>}" "stderr: ${ERR:-<empty>}"
			CASE_OK=0
			return 1
		fi
	done
	return 0
}

case_require() { # description, command...
	local desc=$1
	shift
	if "$@"; then return 0; fi
	fail "$desc"
	CASE_OK=0
	return 1
}

finish_case() { # message
	if [ "$CASE_OK" = 1 ]; then pass "$1"; fi
}

# ------------------------------------------------------- B3: git hooks ----
case_start "B3 clean: the hooks procedure backs up both keys, then runs the installer"
hooks_fixture
load_recover_block hooks
cp "$H/.pi/git-hooks/pre-commit" "$H/.git-templates/hooks/pre-commit"
run_in_home "$H" recover_hooks_install
case_succeeded 'core.hooksPath unset' 'init.templateDir unset'
case_require "the installer ran after the backup" test -f "$H/installer-ran"
case_require "the backup records both keys as unset" grep -qF 'init.templateDir unset' "$H/.pi-recover-backup/git-config.txt"
finish_case "an unchanged template hook and unset keys pass, with both keys saved"

case_start "B3 negative: a template hook with the marker but local edits is kept"
hooks_fixture
load_recover_block hooks
cp "$H/.pi/git-hooks/pre-commit" "$H/.git-templates/hooks/pre-commit"
printf '\n# local check\n' >>"$H/.git-templates/hooks/pre-commit"
cp "$H/.git-templates/hooks/pre-commit" "$DIR/hook.orig"
run_in_home "$H" recover_hooks_install
case_refused 'differs from the tracked wrapper' 'local changes kept'
case_require "the installer did not run" test ! -e "$H/installer-ran"
case_require "the locally edited hook is byte-identical afterwards" cmp -s "$DIR/hook.orig" "$H/.git-templates/hooks/pre-commit"
finish_case "a marker plus local edits stops the procedure and is preserved"

case_start "B3 negative: a staged edit to a tracked wrapper stops the procedure"
hooks_fixture
load_recover_block hooks
printf '\n# staged local edit\n' >>"$H/.pi/git-hooks/pre-commit"
fixture_git -C "$H/.pi" add git-hooks/pre-commit
run_in_home "$H" recover_hooks_install
case_refused 'git-hooks/pre-commit'
case_require "the installer did not run" test ! -e "$H/installer-ran"
case_require "the staged edit is still there" grep -qF '# staged local edit' "$H/.pi/git-hooks/pre-commit"
finish_case "a staged-only wrapper edit is reported and nothing is written"

case_start "B3: GIT_TEMPLATE_DIR selects the checked target (local edit refused, clean accepted)"
hooks_fixture
load_recover_block hooks
mkdir -p "$H/custom-template/hooks"
cp "$H/.pi/git-hooks/pre-push" "$H/custom-template/hooks/pre-push"
printf '\n# custom template edit\n' >>"$H/custom-template/hooks/pre-push"
cp "$H/custom-template/hooks/pre-push" "$DIR/hook.orig"
TEST_TEMPLATE_DIR="$H/custom-template"
run_in_home "$H" recover_hooks_install
case_refused 'custom-template/hooks/pre-push'
case_require "the installer did not run for the edited custom target" test ! -e "$H/installer-ran"
case_require "the custom hook is preserved" cmp -s "$DIR/hook.orig" "$H/custom-template/hooks/pre-push"
rm -f "$H/custom-template/hooks/pre-push"
run_in_home "$H" recover_hooks_install
case_succeeded 'core.hooksPath unset'
case_require "a clean custom template target lets the installer run" test -f "$H/installer-ran"
finish_case "the effective template directory is checked, not always ~/.git-templates"

case_start "B3 negative: a read error on a global key is not treated as unset"
hooks_fixture
load_recover_block hooks
cat >"$BIN/git" <<SH
#!/bin/bash
if [ "\$1" = config ] && [ "\$2" = --global ]; then
	printf 'fatal: bad config line 1\n' >&2
	exit 2
fi
exec "$GIT_REAL" "\$@"
SH
chmod +x "$BIN/git"
EXTRA_PATH="$BIN"
run_in_home "$H" recover_hooks_install
case_refused 'read error for core.hooksPath'
case_require "the installer did not run on a read error" test ! -e "$H/installer-ran"
case_require "no backup was made on a read error" test ! -e "$H/.pi-recover-backup/git-config.txt"
finish_case "git config exit 2 stops the procedure instead of counting as absence"

case_start "B3 negative: a symlinked template hook is not a readable unchanged hook"
hooks_fixture
load_recover_block hooks
ln -s "$H/.pi/git-hooks/pre-commit" "$H/.git-templates/hooks/pre-commit"
run_in_home "$H" recover_hooks_install
case_refused 'symlink'
case_require "the installer did not run with a symlinked target" test ! -e "$H/installer-ran"
finish_case "a symlinked template hook stops the procedure"

case_start "B3 negative: an existing git-config backup is kept and the installer stays off"
hooks_fixture
load_recover_block hooks
mkdir -p "$H/.pi-recover-backup"
printf 'earlier backup\n' >"$H/.pi-recover-backup/git-config.txt"
run_in_home "$H" recover_hooks_install
case_refused 'a backup already exists'
case_require "the existing backup is untouched" grep -qF 'earlier backup' "$H/.pi-recover-backup/git-config.txt"
case_require "the installer did not run" test ! -e "$H/installer-ran"
finish_case "an existing backup stops the procedure before any write"

case_start "B3 negative: a failed backup directory stops the procedure"
hooks_fixture
load_recover_block hooks
printf 'not a directory\n' >"$H/.pi-recover-backup"
run_in_home "$H" recover_hooks_install
case_refused 'cannot create'
case_require "the installer did not run after a failed backup" test ! -e "$H/installer-ran"
case_require "no backup file was created" test ! -e "$H/.pi-recover-backup/git-config.txt"
finish_case "a backup that cannot be created stops before writing"

# ------------------------------------------------------- N3: rc files ------
case_start "N3 clean: the rc procedure makes a verified per-file backup, then appends"
rc_fixture
load_recover_block rc
cp "$H/.bashrc" "$DIR/bashrc.orig"
run_in_home "$H" recover_rc_append "$H/.bashrc" bash
case_succeeded 'appended the pi sandbox block'
case_require "the bash backup is byte-identical to the original" cmp -s "$DIR/bashrc.orig" "$H/.pi-recover-backup/rc.bashrc.bak"
case_require "the rc file carries both markers" grep -qF '# >>> pi sandbox >>>' "$H/.bashrc"
case_require "the closing marker is present too" grep -qF '# <<< pi sandbox <<<' "$H/.bashrc"
finish_case "the bash block was appended only after its own verified backup"

case_start "N3 negative: a second run stops on the marker already appended"
rc_fixture
load_recover_block rc
cp "$H/.bashrc" "$DIR/bashrc.orig"
run_in_home "$H" recover_rc_append "$H/.bashrc" bash
case_succeeded 'appended the pi sandbox block'
cp "$H/.bashrc" "$DIR/bashrc.after"
run_in_home "$H" recover_rc_append "$H/.bashrc" bash
case_refused 'already has a pi sandbox marker'
case_require "the rc file is unchanged by the second run" cmp -s "$DIR/bashrc.after" "$H/.bashrc"
run_in_home "$H" recover_rc_rollback "$H/.bashrc"
case_succeeded 'restored'
case_require "rollback restored exactly the saved rc file" cmp -s "$DIR/bashrc.orig" "$H/.bashrc"
finish_case "existing per-file backup stops re-appending and rollback restores it"

case_start "N3 negative: an existing bash backup is never overwritten"
rc_fixture
load_recover_block rc
cp "$H/.bashrc" "$DIR/bashrc.orig"
mkdir -p "$H/.pi-recover-backup"
printf 'older backup\n' >"$H/.pi-recover-backup/rc.bashrc.bak"
run_in_home "$H" recover_rc_append "$H/.bashrc" bash
case_refused 'a backup already exists'
case_require "the rc file is untouched" cmp -s "$DIR/bashrc.orig" "$H/.bashrc"
case_require "the existing backup is untouched" grep -qF 'older backup' "$H/.pi-recover-backup/rc.bashrc.bak"
finish_case "an existing bash backup stops the procedure and nothing is appended"

case_start "N3 negative: a failed backup leaves the rc file unchanged"
rc_fixture
load_recover_block rc
cp "$H/.bashrc" "$DIR/bashrc.orig"
cat >"$BIN/cp" <<'SH'
#!/bin/bash
exit 1
SH
chmod +x "$BIN/cp"
EXTRA_PATH="$BIN"
run_in_home "$H" recover_rc_append "$H/.bashrc" bash
case_refused 'backup to' 'failed'
case_require "the rc file is unchanged after a failed backup" cmp -s "$DIR/bashrc.orig" "$H/.bashrc"
case_require "a failed backup leaves no backup file behind" test ! -e "$H/.pi-recover-backup/rc.bashrc.bak"
finish_case "a failing cp stops the append and leaves the rc file as it was"

case_start "N3 negative: a missing backup directory failure leaves the rc file unchanged"
rc_fixture
load_recover_block rc
cp "$H/.bashrc" "$DIR/bashrc.orig"
printf 'not a directory\n' >"$H/.pi-recover-backup"
run_in_home "$H" recover_rc_append "$H/.bashrc" bash
case_refused 'cannot create'
case_require "the rc file is unchanged when the backup dir cannot exist" cmp -s "$DIR/bashrc.orig" "$H/.bashrc"
finish_case "no backup directory means no append"

case_start "N3 negative: a missing rc file is not created silently"
rc_fixture
load_recover_block rc
rm -f "$H/.zshrc"
run_in_home "$H" recover_rc_append "$H/.zshrc" zsh
case_refused 'is missing'
case_require "no rc file was created" test ! -e "$H/.zshrc"
finish_case "a missing rc file stops the procedure without creating one"

case_start "N3 negative: rollback without a backup restores nothing"
rc_fixture
load_recover_block rc
cp "$H/.bashrc" "$DIR/bashrc.orig"
run_in_home "$H" recover_rc_rollback "$H/.bashrc"
case_refused 'no backup for'
case_require "the rc file is unchanged without a backup" cmp -s "$DIR/bashrc.orig" "$H/.bashrc"
finish_case "rollback fails closed when its backup is missing"

case_start "N3: bash and zsh each get their own backup and rollback stays per file"
rc_fixture
load_recover_block rc
cp "$H/.bashrc" "$DIR/bashrc.orig"
cp "$H/.zshrc" "$DIR/zshrc.orig"
cat >"$BIN/zsh" <<SH
#!/bin/bash
printf '%s\n' "\$*" >>"$DIR/zsh.log"
exit 0
SH
chmod +x "$BIN/zsh"
EXTRA_PATH="$BIN"
run_in_home "$H" recover_rc_append "$H/.bashrc" bash
case_succeeded 'appended the pi sandbox block'
run_in_home "$H" recover_rc_append "$H/.zshrc" zsh
case_succeeded 'appended the pi sandbox block'
case_require "the zsh check ran with -n" grep -qF -- '-n ' "$DIR/zsh.log"
case_require "the bash backup matches the bash original" cmp -s "$DIR/bashrc.orig" "$H/.pi-recover-backup/rc.bashrc.bak"
case_require "the zsh backup matches the zsh original" cmp -s "$DIR/zshrc.orig" "$H/.pi-recover-backup/rc.zshrc.bak"
case_require "the bash backup is not the zsh file" grep -qF 'BASH_MARKER' "$H/.pi-recover-backup/rc.bashrc.bak"
case_require "no shared rc.bak exists" test ! -e "$H/.pi-recover-backup/rc.bak"
printf '# touched\n' >>"$H/.bashrc"
printf '# touched\n' >>"$H/.zshrc"
run_in_home "$H" recover_rc_rollback "$H/.bashrc"
case_succeeded 'restored'
case_require "bash rollback restores the bash backup only" cmp -s "$DIR/bashrc.orig" "$H/.bashrc"
case_require "zsh was not touched by the bash rollback" grep -qF '# touched' "$H/.zshrc"
run_in_home "$H" recover_rc_rollback "$H/.zshrc"
case_succeeded 'restored'
case_require "zsh rollback restores the zsh backup" cmp -s "$DIR/zshrc.orig" "$H/.zshrc"
finish_case "two shells, two backups; each rollback uses exactly its own file"

case_start "N3: zsh is syntax-checked with zsh -n, never bash -n"
rc_fixture
load_recover_block rc
cp "$H/.zshrc" "$DIR/zshrc.orig"
cat >"$BIN/bash" <<'SH'
#!/bin/bash
exit 1
SH
cat >"$BIN/zsh" <<SH
#!/bin/bash
printf '%s\n' "\$*" >>"$DIR/zsh.log"
exit 0
SH
chmod +x "$BIN/bash" "$BIN/zsh"
EXTRA_PATH="$BIN"
run_in_home "$H" recover_rc_append "$H/.zshrc" zsh
case_succeeded 'appended the pi sandbox block'
case_require "the zsh check ran with -n" grep -qF -- '-n ' "$DIR/zsh.log"
finish_case "a broken bash cannot block a zsh rc append because zsh -n was used"

case_start "N3 negative: a failed zsh syntax check leaves the rc file unchanged"
rc_fixture
load_recover_block rc
cp "$H/.zshrc" "$DIR/zshrc.orig"
cat >"$BIN/zsh" <<'SH'
#!/bin/bash
exit 1
SH
chmod +x "$BIN/zsh"
EXTRA_PATH="$BIN"
run_in_home "$H" recover_rc_append "$H/.zshrc" zsh
case_refused 'syntax check failed'
case_require "the zsh rc file is unchanged after a failed check" cmp -s "$DIR/zshrc.orig" "$H/.zshrc"
case_require "the backup is kept for inspection" test -f "$H/.pi-recover-backup/rc.zshrc.bak"
finish_case "a failed zsh -n stops before writing and keeps the backup"

case_start "N3 negative: an existing marker in the rc file stops the procedure"
rc_fixture
load_recover_block rc
printf '# >>> pi sandbox >>>\n' >>"$H/.bashrc"
cp "$H/.bashrc" "$DIR/bashrc.orig"
run_in_home "$H" recover_rc_append "$H/.bashrc" bash
case_refused 'already has a pi sandbox marker'
case_require "the rc file is unchanged with an existing marker" cmp -s "$DIR/bashrc.orig" "$H/.bashrc"
case_require "no backup was made when the marker conflicted" test ! -e "$H/.pi-recover-backup/rc.bashrc.bak"
finish_case "a marker conflict stops before backup or append"

# ------------------------------------------------------------------- summary ---
printf '\n== install-docs: %d case(s), %d ok, %d failed\n' "$CASE_N" "$PASS_N" "$FAIL_N"
[ "$FAIL_N" -eq 0 ]
