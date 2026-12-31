#!/bin/bash
# The install instructions stay Linux-only and the manual recovery guide stays
# linked and complete.
#
# Why these exist: this tree supports the existing Linux install and nothing
# else, and docs/recover-linux.md is the safe per-file repair path. The old gate
# checked Windows/PowerShell pasteability; the docs are now Linux-only, so the
# same gate holds existence, the guide's ## sections and verify block, the
# Markdown link on every page, the README Linux-only statement, and a fixed list
# of platform tokens out of INSTALL.md and docs/install.md.
#
# Same shape as doc-facts.test.sh: every case plants the documents it argues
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

# good — all four documents as they are supposed to look, so a case can plant
# exactly one fault and blame it. The install docs link docs/recover-linux.md,
# README says Linux-only and links it, and the guide has its required level-2
# sections plus the read-only verify block.
good() {
	doc INSTALL.md <<'DOC'
# Install pi on a bare machine

## 1. git, before the clone

```bash
sudo apt-get install -y git
git --version
```

## 2. Clone, then run the installer

```bash
git clone https://github.com/x/pi.git ~/.pi && cd ~/.pi && ./setup.sh
```

Repairing and verifying an existing Linux install by hand is
[docs/recover-linux.md](docs/recover-linux.md).
DOC
	doc docs/install.md <<'DOC'
# Install reference

## Prerequisites

```bash
git --version && node --version
```

Repairing and verifying an existing Linux install by hand is
[docs/recover-linux.md](recover-linux.md).
DOC
	doc docs/recover-linux.md <<'DOC'
# Recover an existing Linux install by hand

## 1. Dependencies and versions (read-only)

## 2. PATH and symlinks

## 3. Git hooks

## 4. Sandbox and the `pi()` wrapper

## 5. Units and recovery after a reboot

```bash
systemctl --user list-units 'pi-*' 'herdr-*' --all
```

## 6. Rollback per file
DOC
	doc README.md <<'DOC'
# pi agent config & security setup

**Linux-only**: this tree supports the existing Linux install and nothing else.

Repairing and verifying an existing Linux install by hand is
[docs/recover-linux.md](docs/recover-linux.md).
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
case_start "the Linux-only shape the check asks for passes, so a failure below is the planted fault"
good
check
expect_pass_with 'PASS install-docs' 'Linux-only install docs'

# ------------------------------------------- existence and non-empty documents --
case_start "a missing INSTALL.md is a FAIL, with the path"
good
rm -f "$DIR/root/INSTALL.md"
check
expect_fail_with 'FAIL install-docs' 'INSTALL.md' 'missing'

case_start "an empty docs/install.md is a FAIL, with the path"
good
: >"$DIR/root/docs/install.md"
check
expect_fail_with 'FAIL install-docs' 'docs/install.md' 'empty'

# ------------------------------------------------- the recovery guide sections --
case_start "a missing Rollback ## section in docs/recover-linux.md is a FAIL"
good
doc docs/recover-linux.md <<'DOC'
# Recover an existing Linux install by hand

## 1. Dependencies and versions (read-only)

## 2. PATH and symlinks

## 3. Git hooks

## 4. Sandbox and the `pi()` wrapper

## 5. Units and recovery after a reboot

```bash
systemctl --user list-units 'pi-*' 'herdr-*' --all
```
DOC
check
expect_fail_with 'FAIL install-docs' 'docs/recover-linux.md' "no 'rollback' ## section"

case_start "a missing read-only verification block in docs/recover-linux.md is a FAIL"
good
doc docs/recover-linux.md <<'DOC'
# Recover an existing Linux install by hand

## 1. Dependencies and versions (read-only)

## 2. PATH and symlinks

## 3. Git hooks

## 4. Sandbox and the `pi()` wrapper

## 5. Units and recovery after a reboot

## 6. Rollback per file
DOC
check
expect_fail_with 'FAIL install-docs' 'docs/recover-linux.md' 'no read-only verification block'

# --------------------------------------------------- the Markdown link on pages --
case_start "INSTALL.md without a Markdown link to docs/recover-linux.md is a FAIL"
good
doc INSTALL.md <<'DOC'
# Install pi on a bare machine

Linux-only instructions belong in docs/recover-linux.md.
DOC
check
expect_fail_with 'FAIL install-docs' 'INSTALL.md' 'no Markdown link whose target resolves to docs/recover-linux.md'

case_start "docs/install.md without its relative Markdown link to the guide is a FAIL"
good
doc docs/install.md <<'DOC'
# Install reference

Linux-only install reference.
DOC
check
expect_fail_with 'FAIL install-docs' 'docs/install.md' 'no Markdown link whose target resolves to docs/recover-linux.md'

case_start "README.md without a Markdown link to docs/recover-linux.md is a FAIL"
good
doc README.md <<'DOC'
# pi agent config & security setup

**Linux-only**: this tree supports the existing Linux install and nothing else.
DOC
check
expect_fail_with 'FAIL install-docs' 'README.md' 'no Markdown link whose target resolves to docs/recover-linux.md'

# --------------------------------------------------- Linux-only README statement --
case_start "README.md that drops the Linux-only statement is a FAIL"
good
doc README.md <<'DOC'
# pi agent config & security setup

This tree supports the existing install.

[docs/recover-linux.md](docs/recover-linux.md)
DOC
check
expect_fail_with 'FAIL install-docs' 'README.md' "does not say 'Linux-only'"

# ------------------------------------------- fixed forbidden platform tokens ---
case_start "a platform token in INSTALL.md is a FAIL, with file:line and the token"
good
doc INSTALL.md <<'DOC'
# Install pi on a bare machine

winget install --id Git.Git -e --source winget
DOC
check
expect_fail_with 'FAIL install-docs' 'INSTALL.md:3' "forbidden platform token 'winget'"

case_start "a .ps1 reference in docs/install.md is a FAIL, with file:line and the token"
good
doc docs/install.md <<'DOC'
# Install reference

Run setup.ps1 to install.
DOC
check
expect_fail_with 'FAIL install-docs' 'docs/install.md:3' "forbidden platform token '.ps1'"

# ----------------------------------- && in a bash block is correct, not a fault --
case_start "a bash block keeps && — that is how the Linux clone is written"
good
check
expect_pass_with 'PASS install-docs'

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
