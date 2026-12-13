#!/usr/bin/env bash
# test-preflight-suites-changed.sh — preflight's suites check runs the suites this diff can break,
# through the checkout's bin/test-changed, and prints which of its paths it took.
#
# Every fixture is a throwaway git repo whose two shell suites each touch a marker, so "ran" and
# "did not run" are files on disk, not a claim about a summary line. The check function is sourced
# from bin/preflight and pointed at the fixture, exactly the way the check is chosen in a real run.
set -uo pipefail

here=$(cd -- "$(dirname -- "$(readlink -f -- "${BASH_SOURCE[0]}")")" && pwd)
ROOT=$(cd -- "$here/../.." && pwd)
PF=$ROOT/bin/preflight
[ -x "$PF" ] || {
	printf 'FAIL: no executable %s\n' "$PF" >&2
	exit 1
}

TMP=$(mktemp -d "${TMPDIR:-/tmp}/test-preflight-suites-changed.XXXXXX") || exit 1
trap 'rm -rf -- "$TMP"' EXIT

fails=0
skips=0
pass() { printf 'ok   %s\n' "$1"; }
fail() {
	printf 'FAIL %s\n' "$1" >&2
	fails=$((fails + 1))
}
skip() {
	printf 'skip %s\n' "$1"
	skips=$((skips + 1))
}
check() { # check <name> <condition-command...>
	local name=$1
	shift
	if "$@" >/dev/null 2>&1; then pass "$name"; else fail "$name"; fi
}

# --- fixtures -----------------------------------------------------------------------------------
fx=""
mkfix() {
	fx=$TMP/$1
	mkdir -p "$fx"
	git -C "$fx" init -q -b main >/dev/null 2>&1
	git -C "$fx" config user.email t@example.com
	git -C "$fx" config user.name t
}
addfile() { # addfile <path> <content>
	mkdir -p "$(dirname -- "$fx/$1")"
	printf '%s\n' "$2" >"$fx/$1"
}
# shell_suite <name> <path it names> [exit-code] — the suite drops a marker beside itself, so the
# test reads what ran off the disk instead of off a sentence.
shell_suite() {
	local code=${3:-0}
	addfile "scripts/tests/$1.test.sh" "#!/usr/bin/env bash
# exercises $2
: >\"\$(dirname -- \"\$0\")/$1.ran\"
echo 'ok $1'
exit $code"
	chmod +x "$fx/scripts/tests/$1.test.sh"
}
commitfix() {
	git -C "$fx" add -A >/dev/null 2>&1
	git -C "$fx" commit -qm "${1:-fixture}" >/dev/null 2>&1
}
ran_marker() { [ -e "$fx/scripts/tests/$1.ran" ]; }
# ab_fixture <name> — two shell suites, each naming one path, and a change to bin/a.
ab_fixture() {
	mkfix "$1"
	addfile bin/a 'a'
	addfile bin/b 'b'
	shell_suite a bin/a
	shell_suite b bin/b
	commitfix init
	echo change >>"$fx/bin/a"
}

# run_suites <fixture> [preflight-file] — run the suites check there and print its output, exit
# status and all. PATH carries no test-changed: the tool the check finds is the one it was meant
# to find, never a stray copy that happens to be installed.
run_suites() {
	local fix=$1 pf=${2:-$PF}
	env PATH=/usr/bin:/bin bash -c '
		set -uo pipefail
		. "$1" >/dev/null 2>&1
		set +e
		PF_CWD=$2
		# The tree the diff was read from, when it is not the checkout we were pointed at.
		PF_READ=${PF_READ_READ:-}
		PF_SHAPE=pi
		PF_SHAPE_NAME="pi checkout"
		PF_TRUNK=main
		PF_BASE=""
		PF_JOBS=2
		# The unit runner keeps its answers in the shared ledger; keep this one in the temp dir,
		# where nobody else reads it and the fixture stays clean.
		export PI_RECEIPT_DIR=$3
		PREFLIGHT_TMP=$(mktemp -d)
		receipt_init "$2"
		pf_check_suites
		rc=$?
		rm -rf "$PREFLIGHT_TMP"
		exit $rc
	' _ "$pf" "$fix" "$TMP/receipts" 2>&1
}

# --- 1. a diff that can only break one suite runs only that suite --------------------------------
ab_fixture one
out=$(run_suites "$fx")
rc=$?
check "1: the check passes" [ "$rc" = 0 ]
check "1: the suite bin/a can break ran" ran_marker a
check "1: the suite it cannot break did not run" bash -c "! [ -e $fx/scripts/tests/b.ran ]"
case $out in
*'suites: selected by bin/test-changed (1 of 2)'*) check "1: the line says selected, and 1 of 2" true ;;
*) check "1: the line says selected, and 1 of 2" false ;;
esac
case $out in
*'test-changed: ran 1 of 2 suites'*) check "1: bin/test-changed's own summary is under it" true ;;
*) check "1: bin/test-changed's own summary is under it" false ;;
esac

# --- 2. a diff that touches the gate runs every suite, and the line counts 2 of 2 ---------------
ab_fixture two
addfile .github/workflows/test.yml 'on: push'
out=$(run_suites "$fx")
rc=$?
check "2: the check passes" [ "$rc" = 0 ]
check "2: the unselected suite ran too" ran_marker b
case $out in
*'suites: selected by bin/test-changed (2 of 2)'*) check "2: the line says 2 of 2" true ;;
*) check "2: the line says 2 of 2" false ;;
esac
case $out in
*'test-changed: ran 2 of 2 suites'*) check "2: bin/test-changed's summary says all 2 ran" true ;;
*) check "2: bin/test-changed's summary says all 2 ran" false ;;
esac

# --- 3. PI_PREFLIGHT_ALL_SUITES=1 runs every suite, and the line names the variable ---------------
ab_fixture three
out=$(PI_PREFLIGHT_ALL_SUITES=1 run_suites "$fx")
rc=$?
check "3: the check passes" [ "$rc" = 0 ]
check "3: both suites ran" ran_marker a
check "3: both suites ran" ran_marker b
case $out in
*'suites: all, asked by PI_PREFLIGHT_ALL_SUITES=1'*) check "3: the line names the variable" true ;;
*) check "3: the line names the variable" false ;;
esac

# --- 4. a checkout with no bin/test-changed keeps the old path, unchanged -------------------------
# The copy sits in its own bin/ so neither the checkout's tool nor this tree's beside it is found,
# and PATH has none either — that is the project shape the old path is for.
ab_fixture four
mkdir -p "$TMP/notool/bin"
cp "$PF" "$TMP/notool/bin/preflight"
out=$(run_suites "$fx" "$TMP/notool/bin/preflight")
rc=$?
check "4: the check passes" [ "$rc" = 0 ]
check "4: both suites ran" ran_marker a
check "4: both suites ran" ran_marker b
case $out in
*'suites: all, no bin/test-changed in this checkout'*) check "4: the line says there was no tool" true ;;
*) check "4: the line says there was no tool" false ;;
esac
case $out in
*'suite(s) discovered'*) check "4: the old unit runner's own summary is there" true ;;
*) check "4: the old unit runner's own summary is there" false ;;
esac

# --- 5. a selected suite that fails fails the check, naming it ------------------------------------
mkfix five
addfile bin/a 'a'
addfile bin/b 'b'
mkdir -p "$fx/scripts/tests"
addfile scripts/tests/a.test.sh '#!/usr/bin/env bash
# exercises bin/a
echo "boom: a.test.sh"
exit 1'
chmod +x "$fx/scripts/tests/a.test.sh"
shell_suite b bin/b
commitfix init
echo change >>"$fx/bin/a"
out=$(run_suites "$fx")
rc=$?
check "5: the check fails" [ "$rc" = 1 ]
case $out in
*'a.test.sh'*) check "5: the failing suite is named" true ;;
*) check "5: the failing suite is named" false ;;
esac
case $out in
*'boom: a.test.sh'*) check "5: its own failure text is shown, not swallowed" true ;;
*) check "5: its own failure text is shown, not swallowed" false ;;
esac
check "5: the suite it could not break did not run" bash -c "! [ -e $fx/scripts/tests/b.ran ]"

# --- 6. the selection is read from the branch's tree, not the caller's checkout -------------------
# `--slug` runs this check from the boss checkout, which is already at the merge base: a selection
# taken there finds no changed path at all, and "0 suites, pass" is the silent skip this file is
# about. The caller's checkout stands at the base and the branch's tree holds the change.
# The caller's checkout stands at the base, clean; only the branch's tree carries the change.
mkfix six-base
addfile bin/a 'a'
addfile bin/b 'b'
shell_suite a bin/a
shell_suite b bin/b
commitfix init
mkfix six-branch
addfile bin/a 'a'
addfile bin/b 'b'
shell_suite a bin/a
shell_suite b bin/b
commitfix init
echo change >>"$fx/bin/a"
branch_fx=$fx
out=$(PF_READ_READ=$branch_fx run_suites "$TMP/six-base")
rc=$?
check "6: the check passes" [ "$rc" = 0 ]
case $out in
*'suites: selected by bin/test-changed (1 of 2)'*) check "6: the selection comes from the branch's tree" true ;;
*) check "6: the selection comes from the branch's tree" false ;;
esac
check "6: the suite bin/a can break ran in that tree" [ -e "$branch_fx/scripts/tests/a.ran" ]
check "6: the other suite did not" bash -c "! [ -e $branch_fx/scripts/tests/b.ran ]"

# --- summary --------------------------------------------------------------------------------------
printf '%s: %d failed, %d skipped\n' "$(basename "$0")" "$fails" "$skips"
[ "$fails" = 0 ] || exit 1
exit 0
