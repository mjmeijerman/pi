#!/usr/bin/env bash
# test-test-changed.sh — bin/test-changed selects the suites a diff can break, says how many it
# skipped, and never narrows silently.
#
# Every fixture is a throwaway git repo, so a "changed path" is a real diff and the map is a real
# map; the tool is pointed at it with PI_CHANGED_ROOT, so the test never writes in this checkout.
set -uo pipefail

here=$(cd -- "$(dirname -- "$(readlink -f -- "${BASH_SOURCE[0]}")")" && pwd)
ROOT=$(cd -- "$here/../.." && pwd)
TC=$ROOT/bin/test-changed
[ -x "$TC" ] || {
	printf 'FAIL: no executable %s\n' "$TC" >&2
	exit 1
}

TMP=$(mktemp -d "${TMPDIR:-/tmp}/test-test-changed.XXXXXX") || exit 1
trap 'rm -rf -- "$TMP"' EXIT

fails=0
skips=0
pass() { printf 'ok   %s\n' "$1"; }
fail() {
	printf 'FAIL %s\n' "$1" >&2
	fails=$((fails + 1))
}
skip() { # <name> — not a failure and not a pass: the check could not be made here
	printf 'skip %s\n' "$1"
	skips=$((skips + 1))
}
check() { # <name> <condition-command...>
	name=$1
	shift
	if "$@" >/dev/null 2>&1; then pass "$name"; else fail "$name"; fi
}

# --- fixtures -----------------------------------------------------------------------------------
# mkfix <name> — a fresh git repo on main with a first commit, so a later edit is a diff.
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
shell_suite() { # shell_suite <name> <path it names> [exit-code]
	local code=${3:-0}
	addfile "scripts/tests/$1.test.sh" "#!/usr/bin/env bash
# exercises $2
echo 'ok $1'
exit $code"
	chmod +x "$fx/scripts/tests/$1.test.sh"
}
commitfix() {
	git -C "$fx" add -A >/dev/null 2>&1
	git -C "$fx" commit -qm "${1:-fixture}" >/dev/null 2>&1
}
tc() { # tc <args...> — the tool, pointed at the fixture
	PI_CHANGED_ROOT=$fx bash "$TC" "$@" 2>&1
}

# An `a`/`b` fixture: two shell suites, each naming one path, and nothing else.
ab_fixture() {
	mkfix "$1"
	addfile bin/a 'a'
	addfile bin/b 'b'
	shell_suite a bin/a
	shell_suite b bin/b
	commitfix init
	echo change >>"$fx/bin/a"
}

# --- 1. a change to bin/a runs A and skips B ----------------------------------------------------
ab_fixture one
out=$(tc --dry-run)
case $out in *'would run 1 of 2 suites'*) check "1: one of two suites selected" true ;; *) check "1: one of two suites selected" false ;; esac
ran=$(printf '%s\n' "$out" | sed -n '/^ran:/,/^skipped:/p')
case $ran in *a.test.sh*) check "1: A is selected" true ;; *) check "1: A is selected" false ;; esac
case $ran in *b.test.sh*) check "1: B is skipped" false ;; *) check "1: B is skipped" true ;; esac
out=$(tc)
case $out in *'test-changed: ran 1 of 2 suites for 1 changed paths in'*) check "1: the summary line says ran 1 of 2" true ;; *) check "1: the summary line says ran 1 of 2" false ;; esac

# --- 2. bin/a-second is named by no test: the fallback runs everything --------------------------
ab_fixture two
echo x >"$fx/bin/a-second"
out=$(tc --dry-run)
case $out in
*'fallback: bin/a-second is named by no test — running all 2 suites'*) check "2: fallback line names the path" true ;;
*) check "2: fallback line names the path" false ;;
esac
case $out in *'would run 2 of 2 suites'*) check "2: both suites run" true ;; *) check "2: both suites run" false ;; esac
# Exact-path rule: a test naming bin/a must not cover bin/a-second.
case $out in *unmapped:*bin/a-second*) check "2: bin/a-second is unmapped" true ;; *) check "2: bin/a-second is unmapped" false ;; esac

# --- 3. bin/pr-ready runs its own suite and skips the agent suite -------------------------------
mkfix three
addfile bin/pr-ready 'ready'
addfile agent/extensions/thing.ts 'export const x = 1;'
addfile agent/extensions/__tests__/thing.test.ts 'import test from "node:test";
test("thing", () => {});'
shell_suite pr-ready bin/pr-ready
commitfix init
echo change >>"$fx/bin/pr-ready"
out=$(tc --dry-run)
case $out in *'scripts/tests/pr-ready.test.sh'*) check "3: the pr-ready suite is selected" true ;; *) check "3: the pr-ready suite is selected" false ;; esac
ran=$(printf '%s\n' "$out" | sed -n '/^ran:/,/^skipped:/p')
case $ran in *thing.test.ts*) check "3: the agent suite is skipped" false ;; *) check "3: the agent suite is skipped" true ;; esac

# --- 4. a changed extension runs its own .test.ts only ------------------------------------------
mkfix four
addfile agent/extensions/clock-times.ts 'export const x = 1;'
addfile agent/extensions/other.ts 'export const y = 1;'
addfile agent/extensions/__tests__/clock-times.test.ts 'import test from "node:test";
// exercises agent/extensions/clock-times.ts
test("clock", () => {});'
addfile agent/extensions/__tests__/other.test.ts 'import test from "node:test";
// exercises agent/extensions/other.ts
test("other", () => {});'
addfile scripts/tests/unrelated.test.sh '#!/usr/bin/env bash
# exercises bin/unrelated
exit 0'
commitfix init
echo change >>"$fx/agent/extensions/clock-times.ts"
out=$(tc --dry-run)
ran=$(printf '%s\n' "$out" | sed -n '/^ran:/,/^skipped:/p')
case $ran in *'agent/extensions/__tests__/clock-times.test.ts'*) check "4: clock-times.test.ts is selected" true ;; *) check "4: clock-times.test.ts is selected" false ;; esac
case $ran in *'other.test.ts'*) check "4: other.test.ts is not selected" false ;; *) check "4: other.test.ts is not selected" true ;; esac
out=$(tc)
case $out in *'test-changed: ran 1 of 3 suites'*) check "4: the selected ts suite runs and passes" true ;; *) check "4: the selected ts suite runs and passes" false ;; esac

# --- 5. the gate itself: bin/preflight and .github/workflows run everything ---------------------
mkfix five
addfile bin/preflight 'x'
addfile bin/a 'a'
shell_suite a bin/a
commitfix init
echo change >>"$fx/bin/preflight"
out=$(tc --dry-run)
case $out in *'gate: bin/preflight is the gate itself — running all 1 suites'*) check "5: bin/preflight names the gate reason" true ;; *) check "5: bin/preflight names the gate reason" false ;; esac
case $out in *'would run 1 of 1 suites'*) check "5: bin/preflight runs everything" true ;; *) check "5: bin/preflight runs everything" false ;; esac
mkfix five-wf
addfile bin/a 'a'
shell_suite a bin/a
addfile .github/workflows/ci.yml 'on: push'
git -C "$fx" add -A >/dev/null 2>&1
git -C "$fx" commit -qm init >/dev/null 2>&1
echo change >>"$fx/.github/workflows/ci.yml"
out=$(tc --dry-run)
case $out in *'gate: .github/workflows/ci.yml'*) check "5: a workflow change is the gate too" true ;; *) check "5: a workflow change is the gate too" false ;; esac

# --- 6. a deleted file selects the suite that named it -----------------------------------------
ab_fixture six
git -C "$fx" -c user.email=t@example.com -c user.name=t commit -qam drop >/dev/null 2>&1 || true
rm -f "$fx/bin/a"
out=$(tc --dry-run)
case $out in *a.test.sh*) check "6: a deleted path still selects its suite" true ;; *) check "6: a deleted path still selects its suite" false ;; esac
case $out in *'would run 1 of 2 suites'*) check "6: only that suite runs" true ;; *) check "6: only that suite runs" false ;; esac

# --- 7. a failing selected suite fails the run; an unselected one does not ----------------------
mkfix seven
addfile bin/a 'a'
shell_suite a bin/a 1
shell_suite b bin/b 1
commitfix init
echo change >>"$fx/bin/a"
out=$(tc)
rc=$?
[ "$rc" = 1 ] && check "7: a failing selected suite exits 1" true || check "7: a failing selected suite exits 1" false
case $out in *'FAILED (exit 1): scripts/tests/a.test.sh'*) check "7: the failing suite is named" true ;; *) check "7: the failing suite is named" false ;; esac
case $out in
*'ok a'*) check "7: its failure text is printed" true ;;
*) check "7: its failure text is printed" false ;;
esac
# Now only make B fail: A green and selected, B red and unselected → exit 0.
mkfix seven-clean
addfile bin/a 'a'
addfile bin/b 'b'
shell_suite a bin/a 0
shell_suite b bin/b 1
commitfix init
echo change >>"$fx/bin/a"
tc >/dev/null 2>&1
rc=$?
[ "$rc" = 0 ] && check "7: an unselected failing suite does not fail the run" true ||
	check "7: an unselected failing suite does not fail the run" false

# --- 8. --dry-run prints the map and the selection, runs nothing -------------------------------
mkfix eight
addfile bin/a 'a'
addfile "scripts/tests/marked.test.sh" '#!/usr/bin/env bash
# exercises bin/a
touch "'"$fx"'/ran.marker"
exit 0'
commitfix init
echo change >>"$fx/bin/a"
out=$(tc --dry-run)
rc=$?
[ "$rc" = 0 ] && check "8: --dry-run exits 0" true || check "8: --dry-run exits 0" false
case $out in *'--- map ---'*) check "8: --dry-run prints the map" true ;; *) check "8: --dry-run prints the map" false ;; esac
case $out in *'--- selection ---'*) check "8: --dry-run prints the selection" true ;; *) check "8: --dry-run prints the selection" false ;; esac
[ -e "$fx/ran.marker" ] && check "8: --dry-run runs nothing" false || check "8: --dry-run runs nothing" true

# --- 9. bin/preflight's own unit list is unchanged; its suites check is what narrows ------------
# The rule that decides the suites check, read straight out of the file: without a selection, the two
# globs the Makefile's scripts-test target runs, or the target itself when its recipe is more. The
# selection is pf_check_suites' now, through this tool — test-preflight-suites-changed.sh pins that.
units_default() { # <preflight-file> <cwd>
	bash -c '
		set -uo pipefail
		. "$1" >/dev/null 2>&1
		set +e
		PF_CWD=$2
		PF_SHAPE=pi
		# A preflight from before the selection moved into pf_check_suites reads PF_FAST here;
		# the one in this tree no longer does, and setting it changes nothing for either.
		PF_FAST=0
		PF_UNIT_NAME=(); PF_UNIT_CMD=()
		pf_suite_units >/dev/null 2>&1
		printf "%s\n" "${PF_UNIT_CMD[@]}"
	' _ "$1" "$2"
}
# suites_line <preflight-file> <cwd> — the suites check's first line there, and nothing else.
suites_line() {
	bash -c '
		set -uo pipefail
		. "$1" >/dev/null 2>&1
		set +e
		PF_CWD=$2
		PF_SHAPE=pi
		PF_SHAPE_NAME="pi checkout"
		PF_TRUNK=main
		PF_BASE=""
		PF_JOBS=2
		export PI_RECEIPT_DIR=$(mktemp -d)
		PREFLIGHT_TMP=$(mktemp -d)
		receipt_init "$2"
		pf_check_suites 2>&1 | head -n 1
	' _ "$1" "$2"
}
# The commit to compare against: locally `main` is there, on the CI runner the checkout is detached
# and single-ref, so the base is asked for four ways and the first that answers wins. No base at
# all is a skip, never a pass and never a failure.
base_commit() { # <cwd> — a commit id on stdout, or nothing and exit 1
	local cwd=$1 cand
	for cand in origin/main main; do
		git -C "$cwd" rev-parse --verify --quiet "$cand^{commit}" && return 0
	done
	cand=$(git -C "$cwd" rev-parse --verify --quiet 'origin/HEAD^{commit}' 2>/dev/null) &&
		git -C "$cwd" merge-base HEAD "$cand" && return 0
	for cand in "${BASE_SHA:-}" "${GITHUB_BASE_REF:-}"; do
		[ -n "$cand" ] || continue
		git -C "$cwd" rev-parse --verify --quiet "$cand^{commit}" && return 0
		git -C "$cwd" rev-parse --verify --quiet "origin/$cand^{commit}" && return 0
	done
	return 1
}
mkdir -p "$TMP/old/bin"
base=$(base_commit "$ROOT") || base=""
now=$(units_default "$ROOT/bin/preflight" "$ROOT")
if [ -n "$base" ] &&
	git -C "$ROOT" show "$base:bin/preflight" >"$TMP/old/bin/preflight" 2>/dev/null; then
	ln -sfn "$ROOT/bin/delegate" "$TMP/old/bin/delegate" 2>/dev/null
	before=$(units_default "$TMP/old/bin/preflight" "$ROOT")
	[ "$now" = "$before" ] && check "9: the default suites list is unchanged" true ||
		check "9: the default suites list is unchanged" false
else
	skip "9: no base commit in this checkout (detached clone?)"
fi
# And the check is what narrows: in the same fixture, pf_check_suites runs the one suite bin/a can
# break out of the three.
mkfix nine
addfile bin/a 'a'
addfile bin/b 'b'
shell_suite a bin/a
shell_suite b bin/b
addfile scripts/tests/c.test.mjs 'import test from "node:test";
test("c", () => {});'
commitfix init
echo change >>"$fx/bin/a"
slow=$(units_default "$ROOT/bin/preflight" "$fx" | wc -l | tr -d ' ')
[ "$slow" = 3 ] && check "9: the fixture's three suites are the unit list" true ||
	check "9: the fixture's three suites are the unit list" false
sel=$(suites_line "$ROOT/bin/preflight" "$fx")
case $sel in
*'suites: selected by bin/test-changed (1 of 3)'*)
	check "9: the suites check narrows to the one suite bin/a can break" true
	;;
*) check "9: the suites check narrows to the one suite bin/a can break" false ;;
esac

# --- 10. where CI has no base commit, case 9 skips instead of failing --------------------------
# The runner's checkout is detached and single-ref, so `show main:bin/preflight` fails there. A
# shallow clone of this branch with no local `main` and no origin/HEAD stands in for it: case 9 must
# say ok or skip, never FAIL. The clone runs this suite again, so the nested run does not clone.
if [ -n "${PI_TEST_CHANGED_NESTED:-}" ]; then
	skip "10: the CI-shaped clone is not cloned again (nested run)"
else
	clone=$TMP/clone
	br=$(git -C "$ROOT" rev-parse --abbrev-ref HEAD 2>/dev/null)
	if [ "$br" = HEAD ];
		then git clone --quiet --depth 1 --no-local "file://$ROOT" "$clone" >/dev/null 2>&1
		else git clone --quiet --depth 1 --no-local --branch "$br" "file://$ROOT" "$clone" >/dev/null 2>&1
	fi
	git -C "$clone" symbolic-ref -d refs/remotes/origin/HEAD >/dev/null 2>&1
	git -C "$clone" branch -D main >/dev/null 2>&1
	git -C "$clone" checkout --detach -q HEAD >/dev/null 2>&1
	if [ ! -x "$clone/scripts/tests/test-test-changed.sh" ]; then
		skip "10: this branch is not in the clone yet (run the suite after committing)"
	else
		out=$(PI_TEST_CHANGED_NESTED=1 bash "$clone/scripts/tests/test-test-changed.sh" 2>&1)
		rc=$?
		case $out in *'FAIL 9:'*) check "10: no base commit is not a failure" false ;; *) check "10: no base commit is not a failure" true ;; esac
		case $out in
		*'ok   9: the default suites list is unchanged'* | *'skip 9: no base commit'*) check "10: case 9 says ok or skip where there is no main" true ;;
		*) check "10: case 9 says ok or skip where there is no main" false ;;
		esac
		[ "$rc" = 0 ] && check "10: the CI-shaped run exits 0" true || check "10: the CI-shaped run exits 0" false
	fi
fi

# --- summary -----------------------------------------------------------------------------------
if [ "$fails" -eq 0 ]; then
	printf 'test-test-changed: all cases passed'
	[ "$skips" -gt 0 ] && printf ' (%d skipped)' "$skips"
	printf '\n'
	exit 0
fi
printf 'test-test-changed: %d case(s) failed\n' "$fails" >&2
exit 1
