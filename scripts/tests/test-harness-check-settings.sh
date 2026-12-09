#!/usr/bin/env bash
# settings_packages_live: the live settings file against the tracked default.
#
# Why these exist, measured: on 2026-11-xx agent/settings.json had been emptied to
# `{"lastChangelogVersion": "1.8.0"}` — no `packages`, so no `pi-observational-memory`, so no `/om`
# command. Three workers spawned that evening each spent the whole turn on the literal text "/om on"
# arriving after their task (19, 32 and 9 tool calls, zero commits). Nothing compared the live file to
# the tracked default, so the emptied file was invisible until the workers paid for it.
#
# A check like this is only worth its line if it fires on the emptied file AND stays quiet on a file
# that is fine, so every case plants a throwaway tree and runs the real check against it with --root:
#
#   1. the emptied file from that evening FAILs, and the line carries the one-line fix;
#   2. a live file naming only one of the two packages FAILs and names the missing one;
#   3. a live file naming both PASSes;
#   4. an extra package is a PASS — the person's own additions are theirs;
#   5. a live file that is not JSON FAILs;
#   6. a live file absent from the harness root itself FAILs (a session there loads nothing);
#   7. the same absence in a checkout that never ran pi is a WARN, not a FAIL: a fresh CI clone and a
#      worktree have no live state, and a gate that reds every clone is a gate somebody disables;
#   8. a folder with no agent/settings.default.json is not a harness and gets no line at all.
#
# Cheap on purpose: no network, no model, no process substitution one shell cannot hold, temp dirs
# under one mktemp -d. Run it by hand, or through `make scripts-test` / scripts/ci-offline.sh.
set -uo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
CHECK="$ROOT_DIR/scripts/harness-check.sh"
[ -f "$CHECK" ] || {
	printf 'FATAL: %s is missing\n' "$CHECK" >&2
	exit 1
}

WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT

PASS_N=0
FAIL_N=0
CASE_N=0
CASE=""
DIR=""
OUT=""
STATUS=0

pass() { PASS_N=$((PASS_N + 1)); printf 'ok   %s: %s\n' "$CASE" "$1"; }
fail() {
	FAIL_N=$((FAIL_N + 1))
	printf 'FAIL %s: %s\n' "$CASE" "$1"
	shift
	[ "$#" -eq 0 ] || printf '%s\n' "$@" | sed 's/^/     /'
}
case_start() {
	CASE_N=$((CASE_N + 1))
	CASE=$1
	DIR="$WORK/case$CASE_N"
	mkdir -p "$DIR/agent"
	printf '{"packages":["npm:pi-web-access","git:example/pi-observational-memory.git"]}\n' \
		>"$DIR/agent/settings.default.json"
}

# run — the check's verdict in STATUS, its output in OUT. PI_HOME is the temp tree, so the tree is the
# harness root for the run: that is what makes "no live file" the harness-root case, not the clone case.
run() {
	OUT=$(PI_HOME="$DIR" HOME="$DIR" bash "$CHECK" --verify-settings-packages --root "$DIR" 2>&1)
	STATUS=$?
}

has() {
	case $OUT in
	*"$1"*) pass "$2" ;;
	*) fail "$2" "missing from output: $1" "$OUT" ;;
	esac
}

# --------------------------------------------------------- the emptied file --
case_start "a live file emptied to lastChangelogVersion only"
printf '{"lastChangelogVersion":"1.8.0"}\n' >"$DIR/agent/settings.json"
run
[ "$STATUS" -ne 0 ] && pass 'it is a FAIL' || fail 'the emptied file passed' "$OUT"
has "declares none of the 2 packages" 'the line names the count it lost'
has "cp agent/settings.default.json agent/settings.json" 'the line carries the one-line fix'
has "FAIL settings-packages-live" 'the check is named on the line'

# ------------------------------------------------- one of two makes it in --
case_start "a live file with only one of the two packages"
printf '{"packages":["npm:pi-web-access"]}\n' >"$DIR/agent/settings.json"
run
[ "$STATUS" -ne 0 ] && pass 'it is a FAIL' || fail 'a file missing a package passed' "$OUT"
has "git:example/pi-observational-memory.git" 'the line names the missing package'

# ------------------------------------------------------------- both good --
case_start "a live file naming both packages"
printf '{"packages":["npm:pi-web-access","git:example/pi-observational-memory.git"]}\n' \
	>"$DIR/agent/settings.json"
run
[ "$STATUS" -eq 0 ] && pass 'it passes' || fail "a complete file failed (exit $STATUS)" "$OUT"
has "carries all 2 package(s)" 'the line says what it compared'

# ---------------------------------------------------- the person's own extra --
case_start "a live file with an extra package"
printf '{"packages":["npm:pi-web-access","git:example/pi-observational-memory.git","npm:pi-mine"]}\n' \
	>"$DIR/agent/settings.json"
run
[ "$STATUS" -eq 0 ] && pass 'an extra package is a PASS' || fail "an extra package was punished (exit $STATUS)" "$OUT"

# ------------------------------------------------------------ not JSON --
case_start "a live file that is not JSON"
printf '{oops\n' >"$DIR/agent/settings.json"
run
[ "$STATUS" -ne 0 ] && pass 'it is a FAIL' || fail 'invalid JSON passed' "$OUT"
has "does not parse as JSON" 'the line says why'

# --------------------------------------- absent in the harness root itself --
case_start "no live file in the harness root"
run
[ "$STATUS" -ne 0 ] && pass 'it is a FAIL' || fail 'a live harness with no settings passed' "$OUT"
has "missing" 'the line says the file is missing'

# --------------------------------------------- absent in a clone or worktree --
case_start "no live file in a checkout that never ran pi"
OUT=$(HOME="$WORK/elsewhere" PI_HOME="$WORK/elsewhere" bash "$CHECK" --verify-settings-packages --root "$DIR" 2>&1)
STATUS=$?
[ "$STATUS" -eq 0 ] && pass 'a clone or worktree is not red for it' || fail "a fresh clone went red (exit $STATUS)" "$OUT"
has "WARN settings-packages-live" 'it is said as one WARN, not silence'
has "cp agent/settings.default.json agent/settings.json" 'the fix is still on the line'

# ------------------------------------------------------ not a harness at all --
case_start "a folder with no tracked default (a project space)"
rm -f "$DIR/agent/settings.default.json"
printf '{}\n' >"$DIR/agent/settings.json"
run
[ "$STATUS" -eq 0 ] && pass 'it passes' || fail 'a project folder was judged by the harness rule' "$OUT"
case $OUT in
*settings-packages-live*) fail 'a project folder got a line about harness settings' "$OUT" ;;
*) pass 'it says nothing about a folder that is not a harness' ;;
esac

# ------------------------------------------------------------ this checkout --
case_start "this checkout, as the harness root would run it"
OUT=$(bash "$CHECK" --verify-settings-packages 2>&1)
STATUS=$?
case $OUT in
*"FAIL settings-packages-live"*)
	fail 'this checkout FAILs its own new check' "$OUT"
	;;
*)
	pass 'no FAIL on this checkout'
	;;
esac

printf '\n%d passed, %d failed\n' "$PASS_N" "$FAIL_N"
[ "$FAIL_N" -eq 0 ]
