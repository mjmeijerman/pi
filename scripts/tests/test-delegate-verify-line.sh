#!/usr/bin/env bash
# Tests for the check list a worker is handed: which suites to run, and who decides.
#
# Why these exist (Radar Vol. 35 blip 29, harness quality evaluation): a worker round was 20-40
# minutes and the largest block in it was verification nobody asked for — `cd agent && npm test`
# (12+ min) and `bin/ci` (130-220 s), run again after every small edit. `bin/test-changed` (PR #327)
# picks the suites the diff touches, but `worker_task_text` named only the spec, the report and the
# port block, so no worker was ever told it exists. Measured 2026-12-09/10: a worker that ran all
# three twice spent ~30 minutes of a ~35-minute round in tools.
#
# What it pins:
#   1. the task text carries `bin/test-changed --base main`, one `bash scripts/mutate-changed.sh`,
#      and `bin/preflight --slug <this worker>` — the worker's own slug, not a copy of a neighbour's;
#   2. the identity line and the ports line are byte-identical to what they were;
#   3. a worker whose spec is about `agent/` gets the same line: the tool does not decide for itself
#      which suite matters, the report has to, so the sentence names the exception instead;
#   4. the line comes after the report line, which is where a worker reading top-down meets it.
#
# No network, no desktop app, no pi: `bin/delegate` only runs its dispatcher when it is executed, so
# sourcing it hands these cases the real function and not a copy of the sentence. Set
# PI_VERIFY_DELEGATE to another `bin/delegate` (main's) to watch the same cases fail before this
# change — that is how the report shows the line was missing.
set -uo pipefail
# Not a worker's suite: a worker's own AGENT_SLUG makes `delegate` refuse its boss-side commands, and
# the environment is this suite's to own.
unset AGENT_SLUG

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DELEGATE=${PI_VERIFY_DELEGATE:-$ROOT/bin/delegate}
[ -x "$DELEGATE" ] || {
	printf 'FATAL: %s is not executable\n' "$DELEGATE" >&2
	exit 1
}

PASS_N=0
FAIL_N=0
pass() {
	PASS_N=$((PASS_N + 1))
	printf 'ok   %s\n' "$1"
}
fail() {
	FAIL_N=$((FAIL_N + 1))
	printf 'FAIL %s\n' "$1"
	[ -n "${2:-}" ] && printf '     %s\n' "$2"
}

# The words, from the function that writes them: exactly what a spawned worker's tab receives.
text() { # <slug> <spec> <report> [<first-port> <last-port>]
	bash -c 'unset AGENT_SLUG; . "$1" >/dev/null 2>&1 || exit 1; shift; worker_task_text "$@"' \
		_ "$DELEGATE" "$@" 2>&1
}

has() { printf '%s\n' "$1" | grep -Fq -- "$2"; }
line() { printf '%s\n' "$1" | sed -n "${2}p"; }
count() { printf '%s\n' "$1" | grep -Fc -- "$2"; }
new_case() { printf '\n-- %s\n' "$1"; }

# --- 1. the two lines that were already there are unchanged ------------------
new_case 'the identity line and the ports line are byte-identical'
BOTH=$(text w1 /s/w1.md /s/w1-report.md 3410 3419)
if [ "$(line "$BOTH" 1)" = 'You ARE the worker w1; never wait for it, never spawn a worker: write your report and stop.' ]; then
	pass 'the first line is the identity line, word for word'
else
	fail 'the identity line changed' "$(line "$BOTH" 1)"
fi
if [ "$(line "$BOTH" 2)" = 'Your ports are $PI_WORKER_PORT-$PI_WORKER_PORTS (3410-3419); never assume 3000/8080.' ]; then
	pass 'the ports line is the second line, word for word'
else
	fail 'the ports line changed' "$(line "$BOTH" 2)"
fi
if [ "$(line "$BOTH" 3)" = 'Read /s/w1.md and do it. Report to /s/w1-report.md.' ]; then
	pass 'the report line is unchanged and third'
else
	fail 'the report line moved or changed' "$(line "$BOTH" 3)"
fi

# --- 2. the check list, in both shapes --------------------------------------
new_case 'the task text says which suites to run'
if has "$BOTH" 'bin/test-changed --base main'; then
	pass 'it names bin/test-changed, which is the tool that existed and was never told'
else
	fail 'bin/test-changed is not in the task text' "$BOTH"
fi
if has "$BOTH" 'bash scripts/mutate-changed.sh'; then
	pass 'it names one mutate-changed run'
else
	fail 'the mutate-changed line is gone' "$BOTH"
fi
if has "$BOTH" 'bin/preflight --slug w1'; then
	pass "preflight is named with this worker's own slug"
else
	fail 'preflight is not named with the slug' "$BOTH"
fi
if has "$BOTH" 'Run the whole suite only if the diff touches `agent/` itself or a gate file, and say in the report why.'; then
	pass 'the exception is stated, so the one judgement stays in the report'
else
	fail 'the exception about agent/ and gate files is gone' "$BOTH"
fi
if [ "$(count "$BOTH" 'bin/test-changed')" = 1 ]; then
	pass 'the check list is written once, not twice'
else
	fail "the check list appears $(count "$BOTH" 'bin/test-changed') times" "$BOTH"
fi
if [ "$(printf '%s\n' "$BOTH" | tail -n 1 | cut -c1-6)" = 'Verify' ]; then
	pass 'the check list is the last line, after the report line'
else
	fail 'the check list is not the last line' "$(printf '%s\n' "$BOTH" | tail -n 1)"
fi

new_case 'a worker with no ports block still gets the check list'
NOPORTS=$(text w2 /s/w2.md /s/w2-report.md)
if [ "$(line "$NOPORTS" 1)" = 'You ARE the worker w2; never wait for it, never spawn a worker: write your report and stop.' ]; then
	pass 'the identity line is unchanged in the two-line shape too'
else
	fail 'the two-line shape lost its identity line' "$(line "$NOPORTS" 1)"
fi
if [ "$(line "$NOPORTS" 2)" = 'Read /s/w2.md and do it. Report to /s/w2-report.md.' ]; then
	pass 'the report line is still second there'
else
	fail 'the two-line shape moved its report line' "$(line "$NOPORTS" 2)"
fi
if has "$NOPORTS" 'bin/preflight --slug w2'; then
	pass "the check list names w2's own slug there as well"
else
	fail 'the check list is missing from the two-line shape' "$NOPORTS"
fi
if has "$NOPORTS" 'bin/preflight --slug w1'; then
	fail "the two-line shape reuses w1's slug" "$NOPORTS"
else
	pass 'no other worker slug leaks in'
fi

# --- 3. a spec about agent/ gets the same line ------------------------------
new_case 'a spec that touches agent/ is not special-cased by the tool'
AGENTSPEC=$(text w3 /s/agent/w3.md /s/w3-report.md 3420 3429)
AGENTLINE=$(printf '%s\n' "$AGENTSPEC" | tail -n 1)
PLAINLINE=$(printf '%s\n' "$BOTH" | tail -n 1)
if [ "$AGENTLINE" = "${PLAINLINE//w1/w3}" ]; then
	pass 'the sentence is the same one, with only the slug different'
else
	fail 'the agent/-touching worker got a different sentence, so the tool is deciding' "$AGENTLINE"
fi
if has "$AGENTLINE" 'Run the whole suite only if the diff touches `agent/` itself'; then
	pass 'the sentence that says when the whole suite is needed is present'
else
	fail 'the exception sentence is missing for the agent/ case' "$AGENTLINE"
fi

printf '\n-- %d passed, %d failed\n' "$PASS_N" "$FAIL_N"
[ "$FAIL_N" -eq 0 ]
