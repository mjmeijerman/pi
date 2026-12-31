#!/usr/bin/env bash
# Tests for the shared CI ledger between bin/preflight and bin/ci: the pure `offline` and `harness`
# checks write and read the space's cache/ci directory, the one bin/ci's jobs use, under the same
# `script:scripts/ci-offline.sh` / `script:scripts/harness-check.sh` unit names.
#
# Why these exist: a `bin/preflight --ci` run paid for scripts/ci-offline.sh in preflight and then
# paid for it again in bin/ci's offline job, and scripts/harness-check.sh twice too, because
# preflight kept those two answers in state/preflight while bin/ci kept them in the space's shared
# ledger. One verdict is enough when both gates ask the same script about the same content tree, and
# it must never be a pass by staleness: a stored FAIL still blocks, --fresh forgets this tree's
# shared receipts, and a receipt from the future or past its TTL is not used.
#
# The fixture scripts append one byte to a marker per run, so the marker's byte count is exactly
# "how many times did the script start". A flag file outside the tree flips a script from green to
# red without moving the tree hash, which is how a stale receipt is caught answering a moved world.
#
# The real bin/ci is driven through a two-row stub table, never modified.
#
# Run it directly, or through scripts/ci-offline.sh, which globs scripts/tests/test-*.sh.
set -uo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
PREFLIGHT="$REPO/bin/preflight"
CI="$REPO/bin/ci"
for f in "$PREFLIGHT" "$CI"; do
	[ -f "$f" ] || {
		printf 'FATAL: %s is missing\n' "$f" >&2
		exit 1
	}
done

WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT
mkdir -p "$WORK/home" "$WORK/repo/scripts"

PASS_N=0
FAIL_N=0
CASE_N=0
CASE=""
OUT=""
RC=0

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
}
expect_rc() { # <why> <0|nonzero>
	case $2 in
	0) [ "$RC" -eq 0 ] && pass "$1" || fail "$1" "exit $RC" "$OUT" ;;
	*) [ "$RC" -ne 0 ] && pass "$1" || fail "$1" "exit 0, expected a refusal" "$OUT" ;;
	esac
}
out_has() {
	if grep -Fq -- "$1" <<<"$OUT"; then
		pass "$2"
	else
		fail "$2" "missing: $1" "$OUT"
	fi
}
out_lacks() {
	if grep -Fq -- "$1" <<<"$OUT"; then
		fail "$2" "unexpected: $1" "$OUT"
	else
		pass "$2"
	fi
}

ROOT=$WORK/root
SPACE=testspace
CACHE=$ROOT/state/spaces/$SPACE/cache/ci
MARK_OFFLINE=$WORK/offline-runs
MARK_HARNESS=$WORK/harness-runs
FAIL_OFFLINE=$WORK/fail-offline
FAIL_HARNESS=$WORK/fail-harness
mkdir -p "$ROOT/state/spaces/$SPACE"
printf '{"name":"%s","project":"%s"}\n' "$SPACE" "$WORK/repo" >"$ROOT/state/spaces/$SPACE/space.json"

cat >"$WORK/repo/scripts/ci-offline.sh" <<'STUB'
#!/usr/bin/env bash
printf 'x\n' >>"$MARK_OFFLINE"
if [ -f "$FAIL_OFFLINE_FLAG" ]; then
	printf 'FAIL offline-case: expected 1, got 2\n'
	printf '== ci-offline: 1 suite(s), 1 failed\n'
	exit 1
fi
printf 'ok   case one: it holds\n'
printf '== ci-offline: 1 suite(s), 0 failed\n'
exit 0
STUB
cat >"$WORK/repo/scripts/harness-check.sh" <<'STUB'
#!/usr/bin/env bash
printf 'x\n' >>"$MARK_HARNESS"
if [ -f "$FAIL_HARNESS_FLAG" ]; then
	printf 'FAIL rule-one   file.sh  broken\n'
	printf '96 passed, 0 warn, 1 failed\n'
	exit 1
fi
printf '97 passed, 0 warn, 0 failed\n'
exit 0
STUB
(
	cd "$WORK/repo" || exit 1
	git init -q -b main
	git config user.email test@example.com
	git config user.name test
	git commit -q --allow-empty -m base
	git checkout -q -b feat
	git add scripts
	git commit -qm 'the two scripts the jobs run'
) || {
	printf 'FATAL: could not build the fixture repo\n' >&2
	exit 1
}

cat >"$WORK/ci.table" <<'TABLE'
offline|bash scripts/ci-offline.sh|-|yes
harness|bash scripts/harness-check.sh|-|yes
TABLE

marker_bytes() { if [ -f "$1" ]; then wc -c <"$1" | tr -d ' '; else printf 0; fi; }

reset_ledgers() {
	rm -rf -- "$ROOT/state/spaces/$SPACE/cache" "$ROOT/state/spaces/$SPACE/state"
	: >"$MARK_OFFLINE"
	: >"$MARK_HARNESS"
	rm -f -- "$FAIL_OFFLINE" "$FAIL_HARNESS"
}

receipt_for() { # <check name> — the shared receipt file for one unit, if any
	grep -l -x -F "check: $1" "$CACHE"/*.receipt 2>/dev/null | head -n 1
}

# run_ck <pf function> — drive a preflight check function against the fixture with a space, the way
# preflight_main does: PF_SPACE settled, tree read from the fixture, ledger pinned to the space's
# preflight store so only the shared ci tier is under test.
run_ck() {
	local fn=$1
	OUT=$(env -i PATH="$PATH" HOME="$WORK/home" TMPDIR="$WORK" PI_SPACE_ROOT="$ROOT" \
		PI_BOSS_ROOT="$ROOT" \
		MARK_OFFLINE="$MARK_OFFLINE" MARK_HARNESS="$MARK_HARNESS" \
		FAIL_OFFLINE_FLAG="$FAIL_OFFLINE" FAIL_HARNESS_FLAG="$FAIL_HARNESS" \
		bash -c '. "$1" >/dev/null 2>&1 || true
			PF_CWD=$2 PF_READ=$2 PF_SPACE=$3
			PREFLIGHT_TMP=$4
			mkdir -p "$PREFLIGHT_TMP"
			PI_RECEIPT_DIR=$5
			RECEIPT_TREE_ROOT=
			receipt_init "$2"
			"$6"
			exit $?' _ "$PREFLIGHT" "$WORK/repo" "$SPACE" "$WORK/tmp-$CASE_N" \
		"$ROOT/state/spaces/$SPACE/state/preflight" "$fn" 2>&1)
	RC=$?
}

run_ci() { # [flags...]
	OUT=$(env -i PATH="$PATH" HOME="$WORK/home" TMPDIR="$WORK" PI_SPACE_ROOT="$ROOT" \
		PI_BOSS_ROOT="$ROOT" \
		MARK_OFFLINE="$MARK_OFFLINE" MARK_HARNESS="$MARK_HARNESS" \
		FAIL_OFFLINE_FLAG="$FAIL_OFFLINE" FAIL_HARNESS_FLAG="$FAIL_HARNESS" \
		bash "$CI" --table "$WORK/ci.table" --space "$SPACE" --cwd "$WORK/repo" \
		--jobs 1 --no-retry "$@" 2>&1)
	RC=$?
}

run_preflight() { # [flags...]
	OUT=$(env -i PATH="$PATH" HOME="$WORK/home" TMPDIR="$WORK" PI_SPACE_ROOT="$ROOT" \
		PI_BOSS_ROOT="$ROOT" \
		MARK_OFFLINE="$MARK_OFFLINE" MARK_HARNESS="$MARK_HARNESS" \
		FAIL_OFFLINE_FLAG="$FAIL_OFFLINE" FAIL_HARNESS_FLAG="$FAIL_HARNESS" \
		bash "$PREFLIGHT" --cwd "$WORK/repo" --space "$SPACE" \
		--only offline --only harness "$@" 2>&1)
	RC=$?
}

run_preflight_one() { # <check> [flags...]
	local check=$1
	shift
	OUT=$(env -i PATH="$PATH" HOME="$WORK/home" TMPDIR="$WORK" PI_SPACE_ROOT="$ROOT" \
		PI_BOSS_ROOT="$ROOT" \
		MARK_OFFLINE="$MARK_OFFLINE" MARK_HARNESS="$MARK_HARNESS" \
		FAIL_OFFLINE_FLAG="$FAIL_OFFLINE" FAIL_HARNESS_FLAG="$FAIL_HARNESS" \
		bash "$PREFLIGHT" --cwd "$WORK/repo" --space "$SPACE" \
		--only "$check" "$@" 2>&1)
	RC=$?
}

# ---------------------------------------------------------------------------
case_start "preflight's offline and harness checks write the shared space ledger"
reset_ledgers
run_ck pf_check_offline
expect_rc "a green offline check passes" 0
[ "$(marker_bytes "$MARK_OFFLINE")" = 2 ] && pass "the offline script ran once" ||
	fail "the offline script ran once" "marker has $(marker_bytes "$MARK_OFFLINE") byte(s)" "$OUT"
[ -n "$(receipt_for script:scripts/ci-offline.sh)" ] && pass "its receipt is in state/spaces/$SPACE/cache/ci" ||
	fail "its receipt is in the shared ci ledger" "no receipt files in $CACHE" "$OUT"

run_ck pf_check_harness
expect_rc "a green harness check passes" 0
[ "$(marker_bytes "$MARK_HARNESS")" = 2 ] && pass "the harness script ran once" ||
	fail "the harness script ran once" "marker has $(marker_bytes "$MARK_HARNESS") byte(s)" "$OUT"
[ -n "$(receipt_for script:scripts/harness-check.sh)" ] && pass "its receipt is in the shared ci ledger" ||
	fail "its receipt is in the shared ci ledger" "no harness receipt in $CACHE" "$OUT"

# ---------------------------------------------------------------------------
case_start "a second run of either check answers from the shared receipt"
run_ck pf_check_offline
expect_rc "the offline receipt answers the second run" 0
out_has "from a receipt" "the pass line says the answer came from the ledger"
[ "$(marker_bytes "$MARK_OFFLINE")" = 2 ] && pass "the offline script was not started again" ||
	fail "the offline script was not started again" "marker has $(marker_bytes "$MARK_OFFLINE") byte(s)" "$OUT"
run_ck pf_check_harness
expect_rc "the harness receipt answers the second run" 0
out_has "from a receipt" "the pass line says the answer came from the ledger"
out_has "97 passed, 0 warn, 0 failed" "and the stored transcript still carries the summary"
[ "$(marker_bytes "$MARK_HARNESS")" = 2 ] && pass "the harness script was not started again" ||
	fail "the harness script was not started again" "marker has $(marker_bytes "$MARK_HARNESS") byte(s)" "$OUT"

# ---------------------------------------------------------------------------
case_start "a shared receipt written by bin/ci answers preflight's checks"
reset_ledgers
run_ci
expect_rc "bin/ci's offline and harness jobs pass" 0
out_lacks "(receipt" "the first bin/ci run reached nothing older"
[ "$(marker_bytes "$MARK_OFFLINE")" = 2 ] && pass "bin/ci ran the offline script once" ||
	fail "bin/ci ran the offline script once" "marker has $(marker_bytes "$MARK_OFFLINE") byte(s)" "$OUT"
[ "$(marker_bytes "$MARK_HARNESS")" = 2 ] && pass "bin/ci ran the harness script once" ||
	fail "bin/ci ran the harness script once" "marker has $(marker_bytes "$MARK_HARNESS") byte(s)" "$OUT"

run_ck pf_check_offline
expect_rc "preflight's offline check reads bin/ci's receipt" 0
out_has "from a receipt" "the pass says the answer came from the ledger"
[ "$(marker_bytes "$MARK_OFFLINE")" = 2 ] && pass "preflight did not start the offline script" ||
	fail "preflight did not start the offline script" "marker has $(marker_bytes "$MARK_OFFLINE") byte(s)" "$OUT"
run_ck pf_check_harness
expect_rc "preflight's harness check reads bin/ci's receipt" 0
out_has "from a receipt" "the pass says the answer came from the ledger"
[ "$(marker_bytes "$MARK_HARNESS")" = 2 ] && pass "preflight did not start the harness script" ||
	fail "preflight did not start the harness script" "marker has $(marker_bytes "$MARK_HARNESS") byte(s)" "$OUT"

# ---------------------------------------------------------------------------
case_start "bin/ci reuses the receipts preflight wrote on the same tree as shared"
reset_ledgers
run_ck pf_check_offline
expect_rc "preflight writes the offline receipt" 0
run_ck pf_check_harness
expect_rc "preflight writes the harness receipt" 0
run_ci
expect_rc "bin/ci is answered by those receipts" 0
out_has "(receipt, shared)" "bin/ci says which tier answered"
offline_line=$(printf '%s\n' "$OUT" | grep -E '^ok +offline ' | head -n 1)
harness_line=$(printf '%s\n' "$OUT" | grep -E '^ok +harness ' | head -n 1)
if grep -Fq "(receipt, shared)" <<<"$offline_line"; then
	pass "the offline job is (receipt, shared)"
else
	fail "the offline job is (receipt, shared)" "$offline_line"
fi
if grep -Fq "(receipt, shared)" <<<"$harness_line"; then
	pass "the harness job is (receipt, shared)"
else
	fail "the harness job is (receipt, shared)" "$harness_line"
fi
[ "$(marker_bytes "$MARK_OFFLINE")" = 2 ] && pass "bin/ci did not rerun the offline script" ||
	fail "bin/ci did not rerun the offline script" "marker has $(marker_bytes "$MARK_OFFLINE") byte(s)" "$OUT"
[ "$(marker_bytes "$MARK_HARNESS")" = 2 ] && pass "bin/ci did not rerun the harness script" ||
	fail "bin/ci did not rerun the harness script" "marker has $(marker_bytes "$MARK_HARNESS") byte(s)" "$OUT"

# ---------------------------------------------------------------------------
case_start "a stored FAIL in the shared ledger still blocks both gates"
reset_ledgers
: >"$FAIL_OFFLINE"
: >"$FAIL_HARNESS"
run_ck pf_check_offline
expect_rc "the failing offline check refuses" nonzero
[ "$(marker_bytes "$MARK_OFFLINE")" = 2 ] && pass "the failing offline script ran once" ||
	fail "the failing offline script ran once" "marker has $(marker_bytes "$MARK_OFFLINE") byte(s)"
run_ck pf_check_offline
expect_rc "the stored offline FAIL still refuses" nonzero
out_has "from a receipt" "the FAIL came from the stored receipt"
[ "$(marker_bytes "$MARK_OFFLINE")" = 2 ] && pass "the stored FAIL was reused, not re-run" ||
	fail "the stored FAIL was reused, not re-run" "marker has $(marker_bytes "$MARK_OFFLINE") byte(s)" "$OUT"
run_ck pf_check_harness
expect_rc "the failing harness check refuses" nonzero
run_ck pf_check_harness
expect_rc "the stored harness FAIL still refuses" nonzero
out_has "from a receipt" "the FAIL came from the stored receipt"
[ "$(marker_bytes "$MARK_HARNESS")" = 2 ] && pass "the stored harness FAIL was reused, not re-run" ||
	fail "the stored harness FAIL was reused, not re-run" "marker has $(marker_bytes "$MARK_HARNESS") byte(s)" "$OUT"

# ---------------------------------------------------------------------------
case_start "a receipt from the future or past its TTL is not used"
reset_ledgers
run_ck pf_check_offline
expect_rc "a green run writes the receipt" 0
offline_receipt=$(receipt_for script:scripts/ci-offline.sh)
if [ -n "$offline_receipt" ]; then
	sed -i 's/^ts: .*/ts: 9999999999/' "$offline_receipt"
	run_ck pf_check_offline
	expect_rc "the check still passes" 0
	out_lacks "from a receipt" "a receipt from the future is ignored"
	[ "$(marker_bytes "$MARK_OFFLINE")" = 4 ] && pass "the script ran again rather than trusting the future receipt" ||
		fail "the script ran again rather than trusting the future receipt" "marker has $(marker_bytes "$MARK_OFFLINE") byte(s)" "$OUT"
	sed -i 's/^ts: .*/ts: 1000000000/' "$offline_receipt"
	run_ck pf_check_offline
	expect_rc "the check still passes" 0
	out_lacks "from a receipt" "a receipt past its TTL is ignored"
	[ "$(marker_bytes "$MARK_OFFLINE")" = 6 ] && pass "the script ran again rather than trusting the expired receipt" ||
		fail "the script ran again rather than trusting the expired receipt" "marker has $(marker_bytes "$MARK_OFFLINE") byte(s)" "$OUT"
else
	fail "a green run writes the receipt" "no offline receipt in $CACHE" "$OUT"
fi

# ---------------------------------------------------------------------------
case_start "preflight end to end writes the shared ledger and keeps its JSON check receipts"
reset_ledgers
run_preflight
expect_rc "the offline and harness checks pass" 0
[ "$(marker_bytes "$MARK_OFFLINE")" = 2 ] && pass "the offline script ran once" ||
	fail "the offline script ran once" "marker has $(marker_bytes "$MARK_OFFLINE") byte(s)" "$OUT"
[ "$(marker_bytes "$MARK_HARNESS")" = 2 ] && pass "the harness script ran once" ||
	fail "the harness script ran once" "marker has $(marker_bytes "$MARK_HARNESS") byte(s)" "$OUT"
[ -n "$(receipt_for script:scripts/ci-offline.sh)" ] && pass "the offline receipt is in cache/ci" ||
	fail "the offline receipt is in cache/ci" "no offline receipt in $CACHE" "$OUT"
[ -n "$(receipt_for script:scripts/harness-check.sh)" ] && pass "the harness receipt is in cache/ci" ||
	fail "the harness receipt is in cache/ci" "no harness receipt in $CACHE" "$OUT"
json_count=$(find "$ROOT/state/spaces/$SPACE/state/preflight" -maxdepth 1 -name '*.json' 2>/dev/null | wc -l | tr -d ' ')
if [ "${json_count:-0}" -ge 2 ]; then
	pass "the check-level JSON receipts stay in state/preflight ($json_count)"
else
	fail "the check-level JSON receipts stay in state/preflight" "found ${json_count:-0} JSON file(s)" "$OUT"
fi
# Drop the check-level JSON receipts so the second run has to reach the shared ledger itself.
rm -f -- "$ROOT/state/spaces/$SPACE/state/preflight"/*.json
run_preflight
expect_rc "the second run passes" 0
out_has "from a receipt" "the checks answer from the shared receipts"
[ "$(marker_bytes "$MARK_OFFLINE")" = 2 ] && pass "the second preflight did not start the offline script" ||
	fail "the second preflight did not start the offline script" "marker has $(marker_bytes "$MARK_OFFLINE") byte(s)" "$OUT"
[ "$(marker_bytes "$MARK_HARNESS")" = 2 ] && pass "the second preflight did not start the harness script" ||
	fail "the second preflight did not start the harness script" "marker has $(marker_bytes "$MARK_HARNESS") byte(s)" "$OUT"

# ---------------------------------------------------------------------------
case_start "--fresh ignores the shared receipts and leaves none of this tree's old verdicts behind"
: >"$FAIL_OFFLINE"
: >"$FAIL_HARNESS"
run_preflight_one offline --fresh
expect_rc "--fresh runs the offline check again and it refuses" nonzero
out_lacks "from a receipt" "--fresh never answered from a receipt"
[ "$(marker_bytes "$MARK_OFFLINE")" = 4 ] && pass "--fresh reran the offline script despite the shared receipt" ||
	fail "--fresh reran the offline script despite the shared receipt" "marker has $(marker_bytes "$MARK_OFFLINE") byte(s)" "$OUT"
offline_receipt=$(receipt_for script:scripts/ci-offline.sh)
harness_receipt=$(receipt_for script:scripts/harness-check.sh)
if [ -n "$offline_receipt" ] && grep -qxF 'exit: 1' "$offline_receipt"; then
	pass "the offline receipt now holds the verdict this fresh run reached"
else
	fail "the offline receipt holds the verdict this fresh run reached" "receipt: ${offline_receipt:-none}" "$(cat -- "$offline_receipt" 2>/dev/null | head -n 6)"
fi
if [ -z "$harness_receipt" ]; then
	pass "--fresh forgot this tree's old harness receipt too"
else
	fail "--fresh forgot this tree's old harness receipt too" "still present: $harness_receipt" "$(cat -- "$harness_receipt" 2>/dev/null | head -n 6)"
fi

# ---------------------------------------------------------------------------
printf '\n%d passed, %d failed in %d cases\n' "$PASS_N" "$FAIL_N" "$CASE_N"
[ "$FAIL_N" -eq 0 ]
