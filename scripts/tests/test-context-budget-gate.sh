#!/usr/bin/env bash
# Tests for scripts/context-budget-gate.sh — spec requirement 26
# (specs/areas/context-budget.md): an offline deterministic gate on context and
# cost budgets, with measured numbers, named missing/corrupt input failures and
# an optional warn mode. Every case is self-contained under one mktemp -d.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
GATE="$ROOT/scripts/context-budget-gate.sh"
[ -f "$GATE" ] || {
	printf 'FATAL: %s is missing\n' "$GATE" >&2
	exit 1
}

WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT

PASS_N=0
FAIL_N=0
CASE=""
pass() { PASS_N=$((PASS_N + 1)); printf 'ok   %s: %s\n' "$CASE" "$1"; }
fail() {
	FAIL_N=$((FAIL_N + 1))
	printf 'FAIL %s: %s\n' "$CASE" "$1"
	shift
	while [ "$#" -gt 0 ]; do printf '       %s\n' "$1"; shift; done
}

# run <args...> — captures stdout/stderr and exit code into OUT/ERR/RC.
run() {
	OUT=$("$GATE" "$@" 2>"$WORK/err")
	RC=$?
	ERR=$(cat "$WORK/err")
}
expect_rc() {
	if [ "$RC" -eq "$1" ]; then pass "exit $1"; else fail "expected exit $1, got $RC" "stdout: $OUT" "stderr: $ERR"; fi
}
expect_out() {
	case $OUT in
	*"$1"*) pass "prints '$1'" ;;
	*) fail "stdout does not contain '$1'" "$OUT" ;;
	esac
}
expect_err() {
	case $ERR in
	*"$1"*) pass "stderr contains '$1'" ;;
	*) fail "stderr does not contain '$1'" "$ERR" ;;
	esac
}

# --------------------------------------------------------------- pass fixture --
CASE='pass within budget'
printf '{"contextTokens": 12345, "costUsd": 0.42}\n' >"$WORK/pass.json"
run --input "$WORK/pass.json"
expect_rc 0
expect_out 'context-budget-gate: PASS'
expect_out 'context_tokens=12345 budget=32000 status=ok'
expect_out 'cost_usd=0.420000 budget=1.000000 status=ok'

# --------------------------------------------------------- fail context budget --
CASE='context over budget fails'
printf '{"contextTokens": 40000, "costUsd": 0.42}\n' >"$WORK/over-context.json"
run --input "$WORK/over-context.json"
expect_rc 1
expect_out 'context-budget-gate: FAIL'
expect_out 'context_tokens=40000 budget=32000 status=over'

# ------------------------------------------------------------ fail cost budget --
CASE='cost over budget fails'
printf '{"contextTokens": 100, "costUsd": 2.5}\n' >"$WORK/over-cost.json"
run --input "$WORK/over-cost.json"
expect_rc 1
expect_out 'cost_usd=2.500000 budget=1.000000 status=over'

# ----------------------------------------------------------------- warn mode --
CASE='warn mode passes over budget with measured numbers'
run --input "$WORK/over-context.json" --warn
expect_rc 0
expect_out 'context-budget-gate: WARN (mode=warn)'
expect_out 'context_tokens=40000 budget=32000 status=over'

# ------------------------------------------------------------- custom budgets --
CASE='custom budgets are honoured'
run --input "$WORK/over-context.json" --max-context 50000 --max-cost 5
expect_rc 0
expect_out 'context_tokens=40000 budget=50000 status=ok'
expect_out 'cost_usd=0.420000 budget=5.000000 status=ok'

# --------------------------------------------------------------- missing data --
CASE='missing data fails by name'
printf '{"contextTokens": 10}\n' >"$WORK/missing.json"
run --input "$WORK/missing.json"
expect_rc 2
expect_err 'missing data: costUsd'
case $OUT in ''*) pass 'no verdict printed for missing data' ;; *) fail 'printed a verdict for missing data' "$OUT" ;; esac

CASE='missing both fields names both'
printf '{}\n' >"$WORK/empty.json"
run --input "$WORK/empty.json"
expect_rc 2
expect_err 'missing data: contextTokens, costUsd'

# -------------------------------------------------------------- corrupt input --
CASE='corrupt JSON fails by name'
printf '{"contextTokens": 10,\n' >"$WORK/corrupt.json"
run --input "$WORK/corrupt.json"
expect_rc 2
expect_err 'corrupt input'

CASE='non-object JSON is corrupt'
printf '[1, 2, 3]\n' >"$WORK/array.json"
run --input "$WORK/array.json"
expect_rc 2
expect_err 'corrupt input: expected a JSON object'

CASE='negative or non-numeric measurement is corrupt'
printf '{"contextTokens": -1, "costUsd": 0}\n' >"$WORK/negative.json"
run --input "$WORK/negative.json"
expect_rc 2
expect_err 'corrupt input: contextTokens'
printf '{"contextTokens": "10", "costUsd": 0}\n' >"$WORK/string.json"
run --input "$WORK/string.json"
expect_rc 2
expect_err 'corrupt input: contextTokens'

CASE='bad budget flag is a usage error'
run --input "$WORK/pass.json" --max-context nope
expect_rc 2
expect_err '--max-context needs a non-negative number'

CASE='missing input file is named'
run --input "$WORK/does-not-exist.json"
expect_rc 2
expect_err 'cannot read input file'

CASE='no input is a usage error'
run
expect_rc 2
expect_err 'needs --input FILE or --session FILE'

# -------------------------------------------------------------- deterministic --
CASE='same input prints the same bytes'
run --input "$WORK/over-context.json"
first_out=$OUT
first_rc=$RC
run --input "$WORK/over-context.json"
if [ "$OUT" = "$first_out" ] && [ "$RC" -eq "$first_rc" ]; then
	pass 'two runs are byte-identical'
else
	fail 'runs differ' "first: $first_out" "second: $OUT"
fi

# -------------------------------------------------------- baseline JSON shape --
CASE='context-baseline JSON report is accepted'
cat >"$WORK/baseline.json" <<'JSON'
{"tokens":{"actual":{"input":100,"cacheRead":200,"cacheWrite":50,"output":30,"total":380}},"cost":{"loggedUsd":0.25,"estimate":"not computed"}}
JSON
run --input "$WORK/baseline.json"
expect_rc 0
expect_out 'context_tokens=380 budget=32000 status=ok'
expect_out 'cost_usd=0.250000 budget=1.000000 status=ok'

# ------------------------------------------------------- read-only session mode --
CASE='session mode measures a JSONL session read-only'
SESSION="$WORK/session.jsonl"
cat >"$SESSION" <<'JSONL'
{"type":"session","id":"s1","version":1}
{"type":"message","id":"m1","message":{"role":"assistant","content":[],"usage":{"input":50,"output":20,"totalTokens":70,"cost":{"total":0.125}}}}
JSONL
before=$(sha256sum "$SESSION" | awk '{print $1}')
run --session "$SESSION"
expect_rc 0
expect_out 'context-budget-gate: PASS'
expect_out 'context_tokens=70 budget=32000 status=ok'
expect_out 'cost_usd=0.125000 budget=1.000000 status=ok'
after=$(sha256sum "$SESSION" | awk '{print $1}')
if [ "$before" = "$after" ]; then pass 'session file is unchanged'; else fail 'session file changed'; fi

CASE='corrupt session measurement fails by name'
printf 'not json at all\n' >"$WORK/bad-session.jsonl"
run --session "$WORK/bad-session.jsonl"
expect_rc 2
expect_err 'corrupt input: 1 malformed line(s) in measurement'

printf '\ncontext-budget-gate: %d passed, %d failed\n' "$PASS_N" "$FAIL_N"
[ "$FAIL_N" -eq 0 ]
