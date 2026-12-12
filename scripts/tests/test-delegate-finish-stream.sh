#!/usr/bin/env bash
# Tests for `delegate finish`'s preflight step, which now shows the gate while it runs, says it is
# alive when the gate goes quiet, and names the gate's first line at once.
#
# Why these exist: finish captured preflight in one command substitution and printed it when the
# gate returned. A project checkout whose docs-only diff borrowed the harness's bin/ci therefore
# showed nothing at all for minutes, and the person read it as a hang — repeatedly (the 2026-12-12
# report). Preflight prints a header and then one line per check as each finishes; the capture is
# what hid them. A wait that says nothing is indistinguishable from a hang (radar blip 29, harness
# quality evaluation).
#
#   1. the stream is a stream: with three checks a second apart, the first line is on screen a
#      second before the third is printed — not one block at the end;
#   2. the gate's own exit status survives the pipe, the whole run is kept for the failure path,
#      the `FAIL ` line is readable in that copy, and the copy is byte-identical to what was shown;
#   3. a gate that goes quiet says so once per threshold, quotes the last check it named, is
#      silent at `PI_WAIT_TICK=0`, and keeps the spec's 30 s threshold — `PI_WAIT_TICK` can only
#      slow a tick, never speed it up to the wait's own second;
#   4. `--skip-preflight "<reason>"` still records the decision and prints today's single line,
#      without running the gate at all.
#
# No network, no git, no herdr: the gate is a stub, and everything is written under $WORK. Set
# PI_FINISH_STREAM_DELEGATE to another `bin/delegate` (main's) to run the same cases against older
# code, which is how a report shows a case failing before the fix.
set -uo pipefail
# Not a worker's suite: finish is the boss's command, and a worker's own finish is refused by its
# AGENT_SLUG. The environment is this suite's to own (see the Makefile's scripts-test note).
unset AGENT_SLUG

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SRC=${PI_FINISH_STREAM_DELEGATE:-$ROOT/bin/delegate}
[ -f "$SRC" ] || {
	printf 'FATAL: %s is not a file\n' "$SRC" >&2
	exit 1
}
command -v node >/dev/null 2>&1 || {
	printf 'FATAL: node is not on PATH\n' >&2
	exit 1
}

WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT
export HOME="$WORK/home"
export PI_SPACE_ROOT="$WORK/root"
export PI_BOSS_ROOT="$WORK/root"
# The reap before finish's gates reads herdr for finished learners; nothing here is a learner.
export DELEGATE_NO_REAP=1
mkdir -p "$HOME" "$WORK/stub" "$WORK/root/state" "$WORK/proj"
export PATH="$WORK/stub:$PATH"

# Sourcing the delegate is how this suite reaches the one function under test without a worker, a
# space and a branch. BASH_SOURCE[0] is this file, so the script's own dispatch guard stays shut.
# shellcheck source=../../bin/delegate
. "$SRC"
# bin/delegate turns `set -e` on for its own run; this suite reads exit statuses on purpose.
set +e
if ! declare -F stream_preflight >/dev/null; then
	printf 'FATAL: %s defines no stream_preflight\n' "$SRC" >&2
	exit 1
fi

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

# stream <tmp> <stub> [env...] — call the function the way finish does, keeping pf_rc and pf_lines
# in this shell so a case can read them. Never in a subshell: pf_rc is the value under test.
declare pf_rc=0 pf_lines=0
stream() {
	local tmp=$1
	shift
	stream_preflight "$tmp" "$@"
}

# --------------------------------------------------------- 1. it streams, it does not buffer --
new_case 'three checks a second apart reach the screen a second apart'
cat >"$WORK/check-slow" <<'STUB'
#!/usr/bin/env bash
printf 'preflight: docs-only tree in /tmp/demo\n'
sleep 1
printf 'pass  tree     1s  ok\n'
sleep 1
printf 'pass  suites   1s  ok\n'
STUB
chmod +x "$WORK/check-slow"
: >"$WORK/out1"
stream "$WORK/cap1" "$WORK/check-slow" >"$WORK/out1" 2>"$WORK/err1" &
stream_pid=$!
t_first=""
t_third=""
early=1
while kill -0 "$stream_pid" 2>/dev/null; do
	lines=$(wc -l <"$WORK/out1" 2>/dev/null)
	now=$(date +%s%N)
	if [ -z "$t_first" ] && [ "${lines:-0}" -ge 1 ]; then
		t_first=$now
		[ "${lines:-0}" -ge 3 ] || early=2
	fi
	if [ -z "$t_third" ] && [ "${lines:-0}" -ge 3 ]; then t_third=$now; fi
	sleep 0.05
done
wait "$stream_pid"
# One more read after the run: a line can land between the last poll and the exit, and the third
# line of the stub is exactly that line.
lines=$(wc -l <"$WORK/out1" 2>/dev/null)
if [ -z "$t_third" ] && [ "${lines:-0}" -ge 3 ]; then t_third=$(date +%s%N); fi
gap_ms=0
[ -z "$t_first" ] || [ -z "$t_third" ] || gap_ms=$(((t_third - t_first) / 1000000))
printf 'timing: line 1 seen, then line 3 %sms later (each check is 1s apart in the stub)\n' "$gap_ms"
if [ -n "$t_first" ] && [ -n "$t_third" ]; then
	pass 'all three lines arrived'
else
	fail 'the stream never showed three lines' "$(cat "$WORK/out1" 2>/dev/null)"
fi
if [ "$gap_ms" -gt 1000 ]; then
	pass "line 1 arrived ${gap_ms}ms before line 3: the output is streamed, not buffered"
else
	fail "line 1 and line 3 were ${gap_ms}ms apart: the whole run arrived as one block"
fi
if [ "$early" = 2 ]; then
	pass 'line 1 was on screen while lines 2 and 3 were still to come'
else
	fail 'line 1 was only visible after the last line had already landed'
fi
if [ "$(sed -n 1p "$WORK/out1")" = 'preflight: docs-only tree in /tmp/demo' ]; then
	pass "the first line is the runner's own header, shown as printed"
else
	fail 'the first line on screen is not the gate header' "$(sed -n 1,3p "$WORK/out1")"
fi

# ------------------------------------- 2. the exit status, the copy and the FAIL line survive --
new_case 'a gate that fails on its second check keeps its own status, its copy and its FAIL line'
cat >"$WORK/check-fail" <<'STUB'
#!/usr/bin/env bash
printf 'preflight: demo in /tmp\n'
printf 'pass  tree     1s  ok\n'
printf 'FAIL  semgrep  2s  exit 7\n'
exit 7
STUB
chmod +x "$WORK/check-fail"
stream "$WORK/cap2" "$WORK/check-fail" >"$WORK/out2" 2>"$WORK/err2"
if [ "$pf_rc" -eq 7 ]; then
	pass 'the gate exit status 7 is what the caller reads, not a tee or the loop status'
else
	fail "the caller read exit $pf_rc instead of the gate exit 7"
fi
if cmp -s "$WORK/cap2" "$WORK/out2"; then
	pass 'the captured copy is byte-identical to what was shown'
else
	fail 'the copy and the screen disagree' "$(diff -u "$WORK/cap2" "$WORK/out2" | head -20)"
fi
fail_line=$(grep -a '^FAIL ' "$WORK/cap2" | head -n 1)
if [ "$fail_line" = 'FAIL  semgrep  2s  exit 7' ]; then
	pass "the FAIL line is readable from the copy finish quotes: [$fail_line]"
else
	fail "the FAIL line was not extracted from the copy: [$fail_line]"
fi
if [ "$pf_lines" -eq 3 ]; then
	pass 'three lines were shown, one per printed line'
else
	fail "pf_lines says $pf_lines, not 3"
fi

# ------------------------------------------------------------- 3. it says it is still running --
new_case 'a silent gate ticks once per threshold, quotes the last check, and can be silenced'
cat >"$WORK/check-quiet" <<'STUB'
#!/usr/bin/env bash
printf 'preflight: demo in /tmp\n'
printf 'pass  ci     9s  ok\n'
sleep 3
printf 'pass  suites 1s  ok\n'
STUB
chmod +x "$WORK/check-quiet"
PI_WAIT_TICK_SECONDS=1 stream "$WORK/cap3" "$WORK/check-quiet" >"$WORK/out3" 2>"$WORK/err3"
ticks=$(grep -c 'preflight has run' "$WORK/err3" 2>/dev/null)
if [ "${ticks:-0}" -ge 1 ]; then
	pass "$ticks tick line(s) over a 3s silence at a 1s threshold"
else
	fail 'a silent gate printed no tick at all' "$(cat "$WORK/err3" 2>/dev/null)"
fi
if grep -qE '^finish: preflight has run [0-9]+m[0-9][0-9]s — last check: ci$' "$WORK/err3"; then
	pass 'the tick names the elapsed time and the last check the gate named: ci'
else
	fail 'the tick does not name the elapsed time and the last check' "$(cat "$WORK/err3" 2>/dev/null)"
fi
if grep -q '^pass  suites' "$WORK/out3"; then
	pass 'the gate still finished and its last line is on screen'
else
	fail 'the run did not finish' "$(cat "$WORK/out3" 2>/dev/null)"
fi
PI_WAIT_TICK=0 PI_WAIT_TICK_SECONDS=1 stream "$WORK/cap3b" "$WORK/check-quiet" >"$WORK/out3b" 2>"$WORK/err3b"
if [ ! -s "$WORK/err3b" ]; then
	pass 'PI_WAIT_TICK=0 silences the ticks, the same variable `delegate wait` honours'
else
	fail 'PI_WAIT_TICK=0 still printed ticks' "$(cat "$WORK/err3b")"
fi
# The threshold is the spec's 30 s, not the wait's 60 s and not PI_WAIT_TICK's own number: a 3 s
# silence with PI_WAIT_TICK=1 must stay silent, or every preflight line would carry a tick.
PI_WAIT_TICK=1 stream "$WORK/cap3c" "$WORK/check-quiet" >"$WORK/out3c" 2>"$WORK/err3c"
if [ ! -s "$WORK/err3c" ]; then
	pass 'PI_WAIT_TICK=1 does not drag the threshold down to the wait clock: 3s of silence is quiet'
else
	fail 'a 3s silence ticked under PI_WAIT_TICK=1, so the threshold is not the gate s own' "$(cat "$WORK/err3c")"
fi

new_case 'the default threshold is the spec s 30 seconds, measured once'
cat >"$WORK/check-30" <<'STUB'
#!/usr/bin/env bash
printf 'preflight: demo in /tmp\n'
printf 'pass  ci     9s  ok\n'
sleep 32
printf 'pass  suites 1s  ok\n'
STUB
chmod +x "$WORK/check-30"
started=$(date +%s)
stream "$WORK/cap30" "$WORK/check-30" >"$WORK/out30" 2>"$WORK/err30"
ran=$(( $(date +%s) - started ))
ticks30=$(grep -c 'preflight has run' "$WORK/err30" 2>/dev/null)
printf 'timing: a 32s silent gate under the default threshold printed %s tick(s), run took %ss\n' "${ticks30:-0}" "$ran"
if [ "${ticks30:-0}" -eq 1 ]; then
	pass 'exactly one tick over 32s of silence: the threshold is 30s, and it is not repeated early'
else
	fail "a 32s silence printed ${ticks30:-0} ticks instead of one" "$(cat "$WORK/err30")"
fi
if grep -qE '^finish: preflight has run 0m3[0-9]s — last check: ci$' "$WORK/err30"; then
	pass 'the single tick names the 30s threshold, not the end of the run'
else
	fail 'the single tick does not name the 30s threshold' "$(cat "$WORK/err30")"
fi

# -------------------------------------------------- 4. the skip path is still the skip path --
new_case '--skip-preflight records the decision and prints today s single line'
SD="$PI_SPACE_ROOT/state/spaces/demo"
mkdir -p "$SD/specs" "$SD/reports" "$SD/state"
printf '{"name":"demo","project":"%s","git":false,"kind":"project","mode":"sandboxed"}\n' "$WORK/proj" >"$SD/space.json"
printf '# Worker w1\n\nMission: test fixture\n' >"$SD/specs/w1.md"
printf '# Report — w1\n\nMission: a fixture\n\nReview tier: Low\n' >"$SD/reports/w1.md"
cat >"$SD/delegations.json" <<JSON
{"w1":{"slug":"w1","kind":"tab","space":"sp1","spaceName":"demo","tab":"tb1","terminal":"t1","cwd":"$WORK/proj","mode":"sandboxed","thinking":"low","spec":"$SD/specs/w1.md","report":"$SD/reports/w1.md"}}
JSON
reason='no git here, so the gate has nothing to check'
finish_out=$(cmd_finish w1 --skip-preflight "$reason" --keep-open 2>&1)
finish_rc=$?
if [ "$finish_rc" -eq 0 ]; then
	pass 'finish --skip-preflight --keep-open still returns 0'
else
	fail "finish returned $finish_rc" "$finish_out"
fi
if printf '%s\n' "$finish_out" | grep -qxF "finish: w1 — 1/4 preflight: skipped, reason recorded in state/decisions.jsonl: $reason"; then
	pass 'the skip prints exactly the line it always printed'
else
	fail 'the skip line changed' "$(printf '%s\n' "$finish_out" | head -5)"
fi
if [ -f "$SD/state/decisions.jsonl" ] &&
	node -e '
		const fs = require("fs");
		const rows = fs.readFileSync(process.argv[1], "utf8").trim().split("\n").map((l) => JSON.parse(l));
		const pf = rows.filter((r) => r.command === "preflight");
		if (pf.length !== 1) process.exit(1);
		const r = pf[0];
		process.exit(r.decision === "skipped" && r.slug === "w1" && r.reason === process.argv[2] ? 0 : 1);
	' "$SD/state/decisions.jsonl" "$reason"; then
	pass 'one preflight row, decision skipped, the reason and the slug recorded'
else
	fail 'the skip was not recorded once, with its reason' "$(cat "$SD/state/decisions.jsonl" 2>/dev/null)"
fi
if printf '%s\n' "$finish_out" | grep -q 'preflight has run'; then
	fail 'the skip path printed a tick: no gate was run, so nothing may say it was'
else
	pass 'nothing claims a gate ran: no tick, no preflight output'
fi

printf '\n%s passed, %s failed\n' "$PASS_N" "$FAIL_N"
[ "$FAIL_N" -eq 0 ]
