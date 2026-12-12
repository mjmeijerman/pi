#!/usr/bin/env bash
# Tests for bin/preflight's `ci` check: which runner it runs, when it refuses to run at all, and the
# lock that keeps two runners out of one checkout.
#
# Why these exist: `delegate finish` passes `--ci`, and `pf_check_ci` used to fall back to
# `command -v ci` when the checkout had no bin/ci of its own. On this machine `ci` on PATH is
# /home/mark/.pi/bin/ci — the harness's own runner — so a docs-only diff in a project started the
# whole harness matrix nested several processes deep, buffered, printing nothing for minutes. It
# read as a hang and cost the person that wait repeatedly. Four rules are pinned here, each one a
# way that run can never happen again:
#
#   the runner is the checkout's own  a `ci` on PATH that is not inside the tree being checked is
#                                     never run, and the checkout's own bin/ci is not skipped for it;
#                                     a borrowed runner is named before it runs
#   no runner, no failure             a checkout with no bin/ci says so in one line and exits 0
#   a docs-only diff runs nothing     every changed path prose and no `--only ci`: one line naming
#                                     the base, and the runner never starts; `--only ci` runs it
#   one runner per checkout           a second run while the first holds the lock says so and exits
#                                     0 instead of racing it in the same tree
#
# Every case runs the real bin/preflight end to end over a real fixture checkout, with one decoy
# `ci` first on PATH: the decoy writes a marker when it runs, and every case asserts that marker is
# absent unless the case is about the runner running at all.
#
# PREFLIGHT=<path> points the suite at another preflight, which is how a new rule is proved red on
# an older one: PREFLIGHT=/tmp/main-preflight bash scripts/tests/test-preflight-ci-runner.sh
#
# Run it directly, or through scripts/ci-offline.sh, which globs scripts/tests/test-*.sh.
set -uo pipefail

PREFLIGHT="${PREFLIGHT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../../bin" && pwd)/preflight}"
[ -f "$PREFLIGHT" ] || {
	printf 'FATAL: %s is missing\n' "$PREFLIGHT" >&2
	exit 1
}

WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT
mkdir -p "$WORK/home" "$WORK/ledger" "$WORK/state" "$WORK/path"

PASS_N=0
FAIL_N=0
CASE_N=0
CASE=""
OUT=""
RC=0
DECOY=""
OWNED=""
ARGV=""
OWN_RC=0
OWN_SLEEP=0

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
	DECOY="$WORK/decoy$CASE_N"
	OWNED="$WORK/own$CASE_N"
	ARGV="$WORK/argv$CASE_N"
	OWN_RC=0
	OWN_SLEEP=0
	rm -f -- "$DECOY" "$OWNED" "$ARGV"
}
out_has() {
	if printf '%s\n' "$OUT" | grep -Fq -- "$1"; then
		pass "$2"
	else
		fail "$2" "missing: $1" "$OUT"
	fi
}
out_has_not() {
	if printf '%s\n' "$OUT" | grep -Fq -- "$1"; then
		fail "$2" "unexpected: $1" "$OUT"
	else
		pass "$2"
	fi
}
ran() { # ran <marker> — "it ran" / "it never ran", for the two stubs
	if [ -f "$1" ]; then
		fail "$2" "the stub ran: $(cat "$1")"
	else
		pass "$2"
	fi
}

# The decoy: a `ci` outside every checkout, which is what PATH holds on this machine
# (/home/mark/.pi/bin/ci). Its summary says `99/99` on purpose — a borrow that returned a pass
# would be indistinguishable from the checkout's own runner in a green transcript.
cat >"$WORK/path/ci" <<'STUB'
#!/usr/bin/env bash
[ -z "${DECOY_RAN:-}" ] || printf 'ran\n' >>"$DECOY_RAN"
printf 'ci: 99/99 borrowed runner, 0 skipped, 0 failed\n'
exit 0
STUB
chmod +x "$WORK/path/ci"

# own_runner <dir> — the checkout's own bin/ci: records that it ran and with which argv, prints a
# summary line the check has to carry through, and sleeps when a case needs the lock held.
own_runner() {
	mkdir -p "$1/bin"
	cat >"$1/bin/ci" <<'STUB'
#!/usr/bin/env bash
[ -z "${OWN_RAN:-}" ] || printf 'ran\n' >>"$OWN_RAN"
[ -z "${OWN_ARGV:-}" ] || printf '%s\n' "$*" >"$OWN_ARGV"
[ "${OWN_SLEEP:-0}" = 0 ] || sleep "$OWN_SLEEP"
printf 'ci: 3/3 runnable green, 0 skipped, 0 failed\n'
exit "${OWN_RC:-0}"
STUB
	chmod +x "$1/bin/ci"
}

# new_repo <dir> — a real checkout on main with one commit, and a branch `feat` to publish from.
new_repo() {
	mkdir -p "$1"
	git -C "$1" init -q -b main
	printf 'base\n' >"$1/README.md"
	printf 'base\n' >"$1/code.sh"
	git -C "$1" add README.md code.sh
	git -C "$1" -c user.email=t@example.invalid -c user.name=t commit -q -m one
	git -C "$1" -c user.email=t@example.invalid -c user.name=t checkout -q -b feat
}

# commit_only <dir> <path>... — one commit on the current branch touching exactly those paths, so
# the diff the check decides on is the shape the case is about.
commit_only() {
	local dir=$1 f
	shift
	for f in "$@"; do
		mkdir -p "$(dirname "$dir/$f")"
		printf 'change\n' >>"$dir/$f"
	done
	git -C "$dir" add -- "$@"
	git -C "$dir" -c user.email=t@example.invalid -c user.name=t commit -q -m "change: $*"
}

# preflight_ci <cwd> [flags...] — the real preflight over one fixture checkout: env -i, the decoy
# first on PATH, and this suite's own ledger, $PI_STATE and space root, so no case can answer
# another through a receipt or take another's lock.
preflight_ci() {
	local cwd=$1
	shift
	env -i PATH="$WORK/path:/usr/bin:/bin" HOME="$WORK/home" TMPDIR="$WORK" \
		PI_STATE="$WORK/state" PI_RECEIPT_DIR="$WORK/ledger" PI_PREFLIGHT_CACHE_TTL=0 \
		PI_SPACE_ROOT="$WORK/space-root" DECOY_RAN="$DECOY" OWN_RAN="$OWNED" OWN_ARGV="$ARGV" \
		OWN_RC="$OWN_RC" OWN_SLEEP="$OWN_SLEEP" \
		bash "$PREFLIGHT" --cwd "$cwd" "$@"
}
run_ci() { OUT=$(preflight_ci "$@" 2>&1); RC=$?; }

# --- the runner is the checkout's own ---------------------------------------------------------

case_start "a checkout with its own bin/ci runs that runner, not the ci on PATH"
new_repo "$WORK/own-repo"
own_runner "$WORK/own-repo"
commit_only "$WORK/own-repo" code.sh
run_ci "$WORK/own-repo" --ci
[ "$RC" -eq 0 ] && pass "the check passes" || fail "the check passes" "exit $RC" "$OUT"
out_has "ci: 3/3 runnable green, 0 skipped, 0 failed" "the summary is the checkout's own runner's"
out_has_not "ci: 99/99" "the decoy on PATH printed nothing"
[ -f "$OWNED" ] && pass "the checkout's bin/ci ran" || fail "the checkout's bin/ci ran" "$OUT"
ran "$DECOY" "the ci on PATH never ran"
out_has_not "ci: using " "the checkout's own runner is not called a borrow"

case_start "a checkout with no bin/ci says so, and the ci on PATH never runs"
new_repo "$WORK/no-ci-repo"
commit_only "$WORK/no-ci-repo" code.sh
run_ci "$WORK/no-ci-repo" --ci
[ "$RC" -eq 0 ] && pass "a missing runner is not a failure" || fail "a missing runner failed the gate" "exit $RC" "$OUT"
out_has "ci: not run — bin/ci is not in this checkout" "the one line says what is missing"
out_has_not "ci: 99/99" "the decoy on PATH is never borrowed"
ran "$DECOY" "the ci on PATH never ran"

# --- a docs-only diff runs nothing ------------------------------------------------------------

case_start "a docs-only diff with its own runner says docs-only and runs nothing"
new_repo "$WORK/docs-repo"
own_runner "$WORK/docs-repo"
commit_only "$WORK/docs-repo" README.md docs/notes.md LICENSE.txt
run_ci "$WORK/docs-repo" --ci
[ "$RC" -eq 0 ] && pass "the check passes" || fail "the check passes" "exit $RC" "$OUT"
out_has "ci: not run — docs-only diff" "the skip says the diff is prose"
out_has "against " "the skip names the base it read"
ran "$OWNED" "the runner never started"
out_has_not "ci: 3/3" "no runner summary was printed"

case_start "--only ci runs the pipeline on the same docs-only diff: named beats guessed"
run_ci "$WORK/docs-repo" --only ci
[ "$RC" -eq 0 ] && pass "the check passes" || fail "the check passes" "exit $RC" "$OUT"
out_has "ci: 3/3 runnable green, 0 skipped, 0 failed" "the runner ran and its summary came through"
[ -f "$OWNED" ] && pass "the runner ran on a docs-only diff when asked" || fail "the runner ran when asked" "$OUT"

case_start "one code file in the diff takes the docs-only skip away"
new_repo "$WORK/mixed-repo"
own_runner "$WORK/mixed-repo"
commit_only "$WORK/mixed-repo" README.md code.sh
run_ci "$WORK/mixed-repo" --ci
[ "$RC" -eq 0 ] && pass "the check passes" || fail "the check passes" "exit $RC" "$OUT"
out_has "ci: 3/3 runnable green, 0 skipped, 0 failed" "a diff with one code file runs the pipeline"
[ -f "$OWNED" ] && pass "the runner ran" || fail "the runner ran" "$OUT"

# --- one runner per checkout ------------------------------------------------------------------

case_start "a second run in one checkout says another runner is going instead of racing it"
new_repo "$WORK/slow-repo"
own_runner "$WORK/slow-repo"
commit_only "$WORK/slow-repo" code.sh
OWN_SLEEP=3
preflight_ci "$WORK/slow-repo" --ci >"$WORK/slow.out" 2>&1 &
slow_pid=$!
# The lock is the runner's own evidence that it got that far: wait for the marker the stub writes
# first, so the second run cannot win the race by starting before the first one did.
n=0
while [ ! -f "$OWNED" ] && [ "$n" -lt 100 ]; do
	sleep 0.1
	n=$((n + 1))
done
if [ ! -f "$OWNED" ]; then
	fail "the first run started" "the runner's marker never appeared" "$(cat "$WORK/slow.out" 2>/dev/null)"
else
	run_ci "$WORK/slow-repo" --ci
	[ "$RC" -eq 0 ] && pass "the second run does not fail" || fail "the second run does not fail" "exit $RC" "$OUT"
	out_has "ci: not run — another bin/ci is running in this checkout" "the second run says the first is going"
	out_has_not "ci: 3/3" "the second run started no runner of its own"
fi
wait "$slow_pid" 2>/dev/null
slow_rc=$?
if [ "$slow_rc" -eq 0 ]; then
	pass "the first run finished green once the lock was free"
else
	fail "the first run finished green once the lock was free" "exit $slow_rc" "$(tail -n 20 "$WORK/slow.out" 2>/dev/null)"
fi
runs=$(wc -l <"$OWNED" 2>/dev/null | tr -d ' ')
[ "${runs:-0}" = 1 ] && pass "the runner ran exactly once for two runs" ||
	fail "the runner ran exactly once for two runs" "it ran ${runs:-0} time(s)"
if ls "$WORK/state"/preflight-ci-lock-* >/dev/null 2>&1; then
	fail "the lock was released" "a lock directory was left behind: $(ls -d "$WORK/state"/preflight-ci-lock-*)"
else
	pass "the lock was released"
fi

case_start "a lock whose process is gone is taken, not honoured for ever"
new_repo "$WORK/stale-repo"
own_runner "$WORK/stale-repo"
commit_only "$WORK/stale-repo" code.sh
stale=$(printf '%s/preflight-ci-lock-%s' "$WORK/state" "$(cd "$WORK/stale-repo" && pwd -P | sed 's|/|_|g')")
mkdir -p "$stale"
# A pid that cannot be running: the process that held it was killed and left the directory behind.
printf '%s\n' 999999 >"$stale/pid"
run_ci "$WORK/stale-repo" --ci
[ "$RC" -eq 0 ] && pass "the check passes" || fail "the check passes" "exit $RC" "$OUT"
out_has "ci: 3/3 runnable green, 0 skipped, 0 failed" "the stale lock did not stop the run"
[ -f "$OWNED" ] && pass "the runner ran past the stale lock" || fail "the runner ran past the stale lock" "$OUT"

# ---------------------------------------------------------------------------
printf '\n%d passed, %d failed in %d cases\n' "$PASS_N" "$FAIL_N" "$CASE_N"
[ "$FAIL_N" -eq 0 ]
