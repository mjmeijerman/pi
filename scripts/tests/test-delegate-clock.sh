#!/usr/bin/env bash
# Tests for the clock a blocking wait prints: `delegate wait` and `pr-ready --wait`.
#
# Why these exist (Radar Vol. 35 blip 29, harness quality evaluation): a wait was a silent block. On
# 2026-12-09 a boss could not tell thirteen minutes of model work from a hung worker, three times the
# only status came from a false "gone" notification, and once a person was asked how long a worker
# still needed while a 12-minute `npm test` ran invisibly. A wait that says `waiting 4m12s — w1
# working (turn 2)` on stderr is the measurement that question needs; a last line naming the total is
# what makes "how long did that take" answerable afterwards.
#
# What it pins:
#   1. PI_WAIT_TICK=1: the ticks appear on stderr and never on stdout, and the last line reads
#      `waited 0m03s`;
#   2. PI_WAIT_TICK=0: no tick at all, and the last line still names the total;
#   3. --json carries `waited_seconds` and `state`;
#   4. a slug no space records exits 2 with the message and prints no tick (a typo is not a worker
#      that is about to start);
#   5. pr-ready --wait ticks naming the pending checks, and its last line names the total.
#
# No network, no desktop app, nothing written outside $WORK: `gh` is a stub on PATH. Set
# PI_CLOCK_DELEGATE / PI_CLOCK_PR_READY to another checkout's tools (main's) to watch the same cases
# fail before this change.
set -uo pipefail
# Not a worker's suite: `delegate wait` is the boss's side of a worker, and a worker's own AGENT_SLUG
# makes the tool refuse. The environment is this suite's to own, so the slug is cleared here.
unset AGENT_SLUG
unset PI_WAIT_TICK

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DELEGATE=${PI_CLOCK_DELEGATE:-$ROOT/bin/delegate}
PR_READY=${PI_CLOCK_PR_READY:-$ROOT/bin/pr-ready}
for tool in "$DELEGATE" "$PR_READY"; do
	[ -x "$tool" ] || {
		printf 'FATAL: %s is not executable\n' "$tool" >&2
		exit 1
	}
done
for tool in node jq; do
	command -v "$tool" >/dev/null 2>&1 || {
		printf 'FATAL: %s is not on PATH\n' "$tool" >&2
		exit 1
	}
done

WORK="$(mktemp -d)"
WRITER=""
cleanup() {
	[ -z "${WRITER:-}" ] || { kill "$WRITER" 2>/dev/null || true; wait "$WRITER" 2>/dev/null || true; }
	rm -rf -- "$WORK"
}
trap cleanup EXIT
export HOME="$WORK/home"
export PI_SPACE_ROOT="$WORK/root"
export PI_BOSS_ROOT="$WORK/root"
mkdir -p "$HOME" "$WORK/stub" "$WORK/proj" \
	"$PI_SPACE_ROOT/state/spaces/demo/specs" "$PI_SPACE_ROOT/state/spaces/demo/reports" \
	"$PI_SPACE_ROOT/state/spaces/demo/state"

# hc: herdr that answers and names this worker, which is what the word `working` needs. `send` is
# logged, so a case can say whether anything was told.
cat >"$WORK/stub/hc" <<STUB
#!/usr/bin/env bash
printf '%s\n' "\$*" >>"$WORK/hc.log"
if [ "\$1" = ls ]; then
	if [ -f "$WORK/terminals.json" ]; then cat "$WORK/terminals.json"; else printf '{"terminals":[{"id":"t1","state":"working"}]}\n'; fi
	exit 0
fi
exit 0
STUB
chmod +x "$WORK/stub/hc"
export PATH="$WORK/stub:$PATH"
export DELEGATE_POLL_SECONDS=1

SD="$PI_SPACE_ROOT/state/spaces/demo"
SPEC="$SD/specs/w1.md"
REPORT="$SD/reports/w1.md"
printf '# Worker w1\n\nMission: test fixture\n' >"$SPEC"
cat >"$SD/delegations.json" <<JSON
{"w1":{"slug":"w1","kind":"tab","space":"sp1","spaceName":"demo","tab":"tb1","terminal":"t1","cwd":"$WORK/proj","mode":"sandboxed","thinking":"low","spec":"$SPEC","report":"$REPORT","branch":"work"}}
JSON

# The report shape the tool calls written: every required field filled and no placeholder left, so a
# written report reads `reported` rather than "a skeleton".
write_report() { # <one line of prose to tell this report from the last one>
	{
		printf '# Report — w1\n\nMission: a wait shows its clock\n\n'
		printf '%s\n\n' "${1:-}"
		printf 'Review tier: Low\n\nTest change: none: no test file changed\n\n'
		printf '## Evidence\n\nCommand: `bin/preflight --slug w1`\n\nOutput (last 20 lines):\n\n'
		printf '```\npreflight: 0/0 passed on demo in 0s\n```\n'
	} >"$REPORT"
}

PASS_N=0
FAIL_N=0
CASE=""
new_case() {
	CASE="$1"
	printf '\n== %s\n' "$CASE"
}
pass() { PASS_N=$((PASS_N + 1)); printf 'ok   %s: %s\n' "$CASE" "$1"; }
fail() {
	FAIL_N=$((FAIL_N + 1))
	printf 'FAIL %s: %s\n' "$CASE" "$1"
	shift
	[ "$#" -eq 0 ] || printf '%s\n' "$@" | sed 's/^/     /'
}
has_stdout() { grep -Fq -- "$1" <<<"$OUT"; }
has_stderr() { grep -Fq -- "$1" "$ERR" 2>/dev/null; }
stdout_count() { printf '%s\n' "$OUT" | grep -Fc -- "$1" || true; }
stderr_count() { grep -Fc -- "$1" "$ERR" 2>/dev/null || true; }
last_line() { printf '%s\n' "$OUT" | tail -1; }

# ------------------------------------------- 1. the ticks, and the total ----
new_case 'a wait that ticks once a second'
rm -f "$REPORT"
ERR="$WORK/err-tick"
: >"$ERR"
(
	deadline=$((SECONDS + 15))
	while [ "$(grep -Fc -- 'waiting ' "$ERR" 2>/dev/null || true)" -lt 2 ]; do
		[ "$SECONDS" -lt "$deadline" ] || break
		sleep 0.1
	done
	write_report 'the answer, three seconds later'
) &
WRITER=$!
OUT=$(PI_WAIT_TICK=1 "$DELEGATE" wait w1 --timeout 30 2>"$ERR")
RC=$?
kill "$WRITER" 2>/dev/null || true
wait "$WRITER" 2>/dev/null || true
TICKS=$(stderr_count 'waiting ')
if [ "$RC" -eq 0 ]; then pass 'the wait returns on the report'; else fail "the wait did not return (exit $RC)" "$OUT"; fi
if [ "$TICKS" -ge 2 ] && [ "$TICKS" -le 3 ]; then
	pass "$TICKS tick(s) on stderr for a report three seconds in"
else
	fail "$TICKS tick(s) on stderr, expected 2 or 3" "$(cat "$ERR")"
fi
if [ "$(stdout_count 'waiting ')" -eq 0 ]; then pass 'no tick went to stdout'; else fail 'a tick was printed on stdout' "$OUT"; fi
if has_stderr 'waiting 0m0'; then pass 'the tick carries the clock it claims'; else fail 'the tick names no clock' "$(cat "$ERR")"; fi
if has_stderr 'w1 working (turn 1)'; then pass 'the tick names the worker, the word and the turn'; else fail 'the tick does not name the worker state' "$(cat "$ERR")"; fi
case $(last_line) in
"waited 0m0"[1-5]"s — w1 reported (report: $REPORT)")
	pass 'the last line is the total and the report path'
	;;
*)
	fail 'the last line is not the total' "last line: $(last_line)"
	;;
esac
if has_stdout 'the answer, three seconds later'; then pass 'the report is still printed'; else fail 'the report body is missing' "$OUT"; fi

# ------------------------------------- 2. PI_WAIT_TICK=0 is a silent wait ----
new_case 'a wait with the ticks turned off'
rm -f "$REPORT"
( sleep 2; write_report 'the silent answer' ) &
WRITER=$!
ERR="$WORK/err-silent"
OUT=$(PI_WAIT_TICK=0 "$DELEGATE" wait w1 --timeout 30 2>"$ERR")
RC=$?
wait "$WRITER" 2>/dev/null
if [ "$RC" -eq 0 ]; then pass 'the wait returns on the report'; else fail "the wait did not return (exit $RC)" "$OUT"; fi
if [ "$(stderr_count 'waiting ')" -eq 0 ]; then pass 'PI_WAIT_TICK=0 prints no tick'; else fail 'a tick was printed with the ticks off' "$(cat "$ERR")"; fi
if grep -Eq "^waited 0m0[0-9]s — w1 reported" <<<"$(last_line)"; then
	pass 'the last line still names the total'
else
	fail 'the silent wait lost the total' "last line: $(last_line)"
fi

# --------------------------------------------- 3. --json carries the clock ----
new_case '--json'
write_report 'the json answer'
ERR="$WORK/err-json"
OUT=$("$DELEGATE" wait w1 --timeout 15 --json 2>"$ERR")
RC=$?
if [ "$RC" -eq 0 ]; then pass 'it exits 0'; else fail "exit $RC" "$OUT"; fi
if [ "$(printf '%s\n' "$OUT" | grep -c .)" -eq 1 ]; then pass 'it prints one line'; else fail 'it is not one line' "$OUT"; fi
if printf '%s' "$OUT" | jq -e '.state == "reported"' >/dev/null 2>&1; then pass 'the object names the state'; else fail 'no state in the object' "$OUT"; fi
if printf '%s' "$OUT" | jq -e '.waited_seconds | type == "number"' >/dev/null 2>&1; then pass 'the object names the seconds it waited'; else fail 'no waited_seconds in the object' "$OUT"; fi
if has_stdout 'json answer'; then fail 'the report body was printed beside the object' "$OUT"; else pass 'the report body is not mixed into the object'; fi

# ------------------- 3b. decimal args, plus signs, and safe bounds ----
new_case 'decimal seconds, plus signs and overflow bounds'
for pair in 08:8 010:10 000:0 288230376151711744:1000000000 99999999999999999999999999:1000000000; do
	want=${pair#*:}
	got=$(PI_WAIT_TICK=${pair%%:*} bash -c '. "$1" >/dev/null 2>&1; wait_tick_seconds' _ "$DELEGATE" 2>/dev/null)
	if [ "$got" = "$want" ]; then pass "PI_WAIT_TICK=${pair%%:*} is ${want}s"; else fail "PI_WAIT_TICK=${pair%%:*} became [$got], expected ${want}s"; fi
done
for pair in "08:8" "010:10" "+08:8" "+010:10" " +010 :10" "000:0" "1000000000:1000000000" "1000000001:1000000000" "288230376151711744:1000000000" "99999999999999999999999999:1000000000"; do
	raw=${pair%:*}
	want=${pair##*:}
	got=$(bash -c '. "$1" >/dev/null 2>&1; wait_decimal_seconds "$2"' _ "$DELEGATE" "$raw" 2>/dev/null)
	if [ "$got" = "$want" ]; then pass "timeout [$raw] is ${want}s"; else fail "timeout [$raw] became [$got], expected ${want}s"; fi
done
if bash -c '. "$1" >/dev/null 2>&1; wait_decimal_seconds abc' _ "$DELEGATE" >/dev/null 2>&1; then
	fail 'invalid timeout text was accepted as a number'
else
	pass 'invalid timeout text is still refused'
fi
t_i=0
for t in +08 +010 010; do
	t_i=$((t_i + 1))
	rm -f "$REPORT"
	( sleep 1; write_report "the answer for timeout $t" ) &
	WRITER=$!
	ERR="$WORK/err-timeout-arg-$t_i"
	OUT=$(PI_WAIT_TICK=08 "$DELEGATE" wait w1 --timeout "$t" 2>"$ERR")
	RC=$?
	wait "$WRITER" 2>/dev/null
	if [ "$RC" -eq 0 ]; then pass "--timeout $t and PI_WAIT_TICK=08 are accepted as decimal"; else fail "--timeout $t failed (exit $RC)" "$OUT" "$(cat "$ERR")"; fi
	if has_stdout "the answer for timeout $t"; then pass "--timeout $t prints the report"; else fail "--timeout $t report body is missing" "$OUT"; fi
	if [ "$(stderr_count 'waiting ')" -eq 0 ]; then pass "--timeout $t with 8s ticks stayed silent for a 1s wait"; else fail "a tick fired before the 8s decimal tick interval (--timeout $t)" "$(cat "$ERR")"; fi
done
h_i=0
for huge in 288230376151711744 99999999999999999999999999; do
	h_i=$((h_i + 1))
	rm -f "$REPORT"
	( sleep 1; write_report "the overflow answer $h_i" ) &
	WRITER=$!
	ERR="$WORK/err-overflow-$h_i"
	OUT=$(timeout 20 env PI_WAIT_TICK=288230376151711744 "$DELEGATE" wait w1 --timeout "$huge" 2>"$ERR")
	RC=$?
	wait "$WRITER" 2>/dev/null
	if [ "$RC" -eq 0 ]; then pass "overflowing tick/timeout $huge are capped safely"; else fail "overflowing tick/timeout $huge failed (exit $RC)" "$OUT" "$(cat "$ERR")"; fi
	if has_stdout "the overflow answer $h_i"; then pass "overflowing args $huge still print the report"; else fail "overflowing args $huge lost the report" "$OUT"; fi
	if [ "$(stderr_count 'waiting ')" -eq 0 ]; then pass "overflowing tick $huge stayed silent for a 1s wait"; else fail "overflowing tick $huge fired a tick" "$(cat "$ERR")"; fi
done

# --------------------------------- 4. a slug nobody records is not a wait ----
new_case 'a slug no space records'
ERR="$WORK/err-ghost"
OUT=$("$DELEGATE" wait ghost-slug --timeout 5 2>"$ERR")
RC=$?
if [ "$RC" -eq 2 ]; then pass 'it exits 2, a usage answer and not a failure'; else fail "it exits $RC" "$OUT"; fi
if has_stderr 'no such worker: ghost-slug'; then pass 'it names the slug nobody records'; else fail 'the refusal does not name the slug' "$(cat "$ERR")"; fi
if [ "$(stderr_count 'waiting ')" -eq 0 ]; then pass 'it prints no tick for a worker that does not exist'; else fail 'it ticked for a worker that does not exist' "$(cat "$ERR")"; fi
if [ -z "$OUT" ]; then pass 'nothing went to stdout'; else fail 'it printed a report' "$OUT"; fi

# --------------------------------- 5. pr-ready --wait shows its own clock ----
# A `gh` stub: `repo view`, `api graphql` (the head's rollup) and `pr view --json state,headRefOid`.
# A numbered sibling of the fixture (`$GH_FIXTURE.1`, `.2`, …) is one poll, so the wait can be given
# a rollup that goes green on its second read.
cat >"$WORK/stub/gh" <<'STUB'
#!/usr/bin/env bash
count_poll() {
	n=$(( $(cat "$GH_COUNT" 2>/dev/null || printf 0) + 1 ))
	printf '%s\n' "$n" >"$GH_COUNT"
}
case ${1:-} in
repo) printf 'acme/widgets\n' ;;
api)
	count_poll
	f=$GH_FIXTURE
	[ -f "$f.$n" ] && f=$f.$n
	jq -c '{
	  data: { repository: { pullRequest: {
	    headRefOid: .headRefOid,
	    commits: { nodes: [ { commit: { oid: .headRefOid, statusCheckRollup: { contexts: {
	      pageInfo: { hasNextPage: false },
	      nodes: [ (.statusCheckRollup // [])[] ]
	    } } } } ] }
	  } } }
	}' "$f"
	;;
pr)
	for arg in "$@"; do
		case $arg in
		*comments*) printf '{"comments":[]}\n'; exit 0 ;;
		*files*) printf '{"files":[{"path":"bin/x"}]}\n'; exit 0 ;;
		*statusCheckRollup*) printf '{"comments":[]}\n'; exit 0 ;;
		esac
	done
	printf 'OPEN %s\n' "$FULL"
	;;
*) exit 64 ;;
esac
STUB
chmod +x "$WORK/stub/gh"

FULL=1111111111111111111111111111111111111111
# Three checks, two of them still running for two polls, then all three green: the wait has a poll to
# tick on before the verdict, which is what a clock is for.
for poll in 1 2; do
	cat >"$WORK/rollup.json.$poll" <<JSON
{"headRefOid":"$FULL","statusCheckRollup":[
 {"__typename":"CheckRun","name":"unit","status":"IN_PROGRESS","conclusion":""},
 {"__typename":"CheckRun","name":"lint","status":"IN_PROGRESS","conclusion":""},
 {"__typename":"CheckRun","name":"build","status":"COMPLETED","conclusion":"SUCCESS"}]}
JSON
done
cat >"$WORK/rollup.json.3" <<JSON
{"headRefOid":"$FULL","statusCheckRollup":[
 {"__typename":"CheckRun","name":"unit","status":"COMPLETED","conclusion":"SUCCESS"},
 {"__typename":"CheckRun","name":"lint","status":"COMPLETED","conclusion":"SUCCESS"},
 {"__typename":"CheckRun","name":"build","status":"COMPLETED","conclusion":"SUCCESS"}]}
JSON

new_case 'pr-ready --wait that ticks'
ERR="$WORK/err-pr"
OUT=$(env -i PATH="$WORK/stub:/usr/bin:/bin" HOME="$HOME" TMPDIR="$WORK" \
	GH_FIXTURE="$WORK/rollup.json" GH_COUNT="$WORK/count" FULL="$FULL" PI_WAIT_TICK=1 \
	bash "$PR_READY" 209 --sha "$FULL" --min-checks 3 --wait --interval 1 --max 30 \
	--no-prose-review 2>"$ERR")
RC=$?
if [ "$RC" -eq 0 ]; then pass 'the third poll is green, so the wait passes'; else fail "exit $RC" "$OUT"; fi
if [ "$(stderr_count 'waiting ')" -ge 1 ]; then pass 'the wait ticked on stderr'; else fail 'the wait printed no tick' "$(cat "$ERR")"; fi
if has_stderr 'of 3 checks pending: '; then pass 'the tick names how many of how many are pending'; else fail 'the tick counts the wrong thing' "$(cat "$ERR")"; fi
if has_stderr 'unit'; then pass 'the tick names the check it is waiting for'; else fail 'the tick names no check' "$(cat "$ERR")"; fi
if has_stdout 'waiting '; then fail 'a tick went to stdout' "$OUT"; else pass 'no tick went to stdout'; fi
LASTERR=$(tail -1 "$ERR")
if grep -Eq '^waited 0m0[0-9]s — pr 209: checks [0-9]+, pending [0-9]+, fail [0-9]+$' <<<"$LASTERR"; then
	pass 'the last line names the total it waited'
else
	fail 'the last line does not name the total' "last stderr line: $LASTERR"
fi
if has_stdout 'pending 0, fail 0'; then pass 'the verdict is still the rollup it always was'; else fail 'the verdict line changed shape' "$OUT"; fi

printf '\n%s passed, %s failed\n' "$PASS_N" "$FAIL_N"
[ "$FAIL_N" -eq 0 ]
