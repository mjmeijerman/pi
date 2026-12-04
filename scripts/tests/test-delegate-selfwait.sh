#!/usr/bin/env bash
# A worker cannot wait on itself, and cannot spawn a worker.
#
# Why these exist: worker `site-over-mij` (space ai-course, 2026-11-30 18:28) read its own spawn
# wrapper, decided "worker site-over-mij is already working, so I should wait for it", and ran
# `timeout 3300 delegate wait site-over-mij --forever` inside itself. The only worker under that slug
# was the one waiting, and the report it waited for was the one it was never going to write: no
# progress, no report, no branch, and the tab sat there until a person noticed.
#
# A worker carries `AGENT_SLUG=<its slug>` (`cmd_spawn` exports it into the tab's argv), so the
# refusal is one environment variable away. Five cases:
#
#   1. `wait <my own slug>` is refused, names the report, and polls nothing;
#   2. `wait <another slug> --forever` is refused: the forever loop is the boss's;
#   3. `spawn` from inside a worker is refused, before a tab or a jev call;
#   4. with no `AGENT_SLUG` the argument checks are exactly what they were;
#   5. the task text a worker is handed opens with the line that says which worker it is.
#
# No network, no herdr, no pi, nothing written outside $WORK: the fixture is the stub shape
# scripts/tests/delegate-spawn-reported.test.sh builds.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DELEGATE=${PI_SELFWAIT_DELEGATE:-$ROOT/bin/delegate}
[ -x "$DELEGATE" ] || {
	printf 'FATAL: %s is not executable\n' "$DELEGATE" >&2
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
export PI_LEGACY_BOSS_ROOT="$WORK/legacy"
mkdir -p "$HOME" "$PI_SPACE_ROOT/bin" "$WORK/stub" "$PI_LEGACY_BOSS_ROOT/state"
# This suite runs inside a worker as often as not, and the case is the one that sets `AGENT_SLUG`:
# an inherited value would make every "no AGENT_SLUG" case a lie.
unset AGENT_SLUG
# A poll that did happen should say so fast, so case 1 can end in seconds either way.
export DELEGATE_POLL_SECONDS=1
export PATH="$WORK/stub:/usr/local/bin:/usr/bin:/bin:$PATH"

# herdr-app logs every call: case 3 says no tab was opened, and a log is how that is checked.
cat >"$WORK/stub/herdr-app" <<STUB
#!/usr/bin/env bash
printf '%s\n' "\$*" >>"$WORK/herdr.log"
case "\$1 \$2" in
"do space.new") printf '{"space":"sp1","tab":"tb1","pane":"p1","terminal":"t1"}\n' ;;
"do tab.new") printf '{"space":"sp1","tab":"tb2","pane":"p2","terminal":"t2"}\n' ;;
*) printf '{}\n' ;;
esac
STUB
cat >"$WORK/stub/hc" <<STUB
#!/usr/bin/env bash
printf '%s\n' "\$*" >>"$WORK/hc.log"
case "\$1" in
ls) printf '{"terminals":[{"id":"t1","state":"idle"}]}\n' ;;
read) printf 'escape interrupt\n' ;;
*) exit 0 ;;
esac
STUB
cat >"$WORK/stub/gh" <<'STUB'
#!/usr/bin/env bash
printf '[]\n'
STUB
# jev answers from a stub, and logs: a refused spawn must not have cost a call.
cat >"$PI_SPACE_ROOT/bin/jev" <<STUB
#!/usr/bin/env bash
printf '%s\n' "\$*" >>"$WORK/jev.log"
case "\$1" in
plan) printf '{"mode":"bare","route":"remote","thinking":"medium","reason":"stub jev","answered":{"mode":"bare","route":"remote","thinking":"medium"}}\n' ;;
*) printf '{}\n' ;;
esac
STUB
printf '#!/usr/bin/env bash\nexit 0\n' >"$PI_SPACE_ROOT/bin/pi-bare"
chmod +x "$WORK/stub/"* "$PI_SPACE_ROOT/bin/"*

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
run() { OUT=$("$@" 2>&1); RC=$?; }
has() { case $OUT in *"$1"*) return 0 ;; *) return 1 ;; esac; }

PRJ="$WORK/proj"
SD="$PI_SPACE_ROOT/state/spaces/demo"
mkdir -p "$PRJ" "$SD/reports" "$SD/specs" "$SD/state"
printf 'x\n' >"$PRJ/a.txt"
# The record `wait` and `spawn` read: one worker, `w1`, working, its terminal listed by the stub `hc`
# so nothing reads `gone` and the refusal is the only thing in the way.
cat >"$SD/delegations.json" <<REC
{"w1":{"slug":"w1","kind":"tab","space":"sp1","spaceName":"demo","tab":"tb1","pane":"p1","terminal":"t1","cwd":"$PRJ","mode":"bare","thinking":"low","spec":"$SD/specs/w1.spawn.md","report":"$SD/reports/w1.md","branch":"work","started":"2026-01-01T00:00:00.000Z"}}
REC
printf '# Worker `w1`\n\nMission: fixture\n' >"$SD/specs/w1.spawn.md"

# --- 1. a worker waiting on itself -------------------------------------------
new_case 'a worker cannot wait on itself'
rm -f "$WORK/herdr.log" "$WORK/hc.log"
SECONDS=0
OUT=$(AGENT_SLUG=w1 "$DELEGATE" wait w1 2>&1)
RC=$?
TOOK=$SECONDS
if [ "$RC" -ne 0 ]; then pass "the wait exits $RC, not 0"; else fail 'a worker waited on itself and the command succeeded'; fi
if has 'cannot wait on itself'; then pass 'the refusal says what it is'; else fail 'the refusal does not say "cannot wait on itself"' "$OUT"; fi
if has 'reports/w1.md'; then pass 'it names the report the worker has to write'; else fail 'the report path is not named' "$OUT"; fi
if has 'reported (' || has 'restart'; then
	fail 'it started polling or restarting instead of refusing' "$OUT"
else
	pass 'nothing was polled'
fi
if [ "$TOOK" -le 10 ]; then pass "it refused in ${TOOK}s"; else fail "it took ${TOOK}s, so something was polled"; fi

# --- 2. a worker that runs the boss's forever loop ---------------------------
new_case 'a worker cannot run the forever loop, whatever the slug'
SECONDS=0
OUT=$(AGENT_SLUG=w1 "$DELEGATE" wait w2 --forever 2>&1)
RC=$?
TOOK=$SECONDS
if [ "$RC" -ne 0 ]; then pass "the wait exits $RC, not 0"; else fail 'a worker ran --forever and the command succeeded'; fi
if has -- '--forever'; then pass 'the refusal names the flag'; else fail 'the refusal does not name --forever' "$OUT"; fi
if has 'boss'; then pass "it says whose loop this is"; else fail 'it does not say the loop is the boss’s' "$OUT"; fi
if has 'reports/w2.md'; then pass 'it names the report the worker has to write'; else fail 'the report path is not named' "$OUT"; fi
if [ "$TOOK" -le 10 ]; then pass "it refused in ${TOOK}s"; else fail "it took ${TOOK}s, so the loop ran"; fi
# The boss has no AGENT_SLUG, and its loop is the one thing that may block: a bare run must not be
# refused by the same sentence, or the guard has eaten the command it exists beside.
run env -u AGENT_SLUG "$DELEGATE" wait w2 --timeout 1
if has 'cannot wait --forever' || has 'cannot wait on itself'; then
	fail 'the boss was refused by the worker guard' "$OUT"
else
	pass 'the boss is not refused by the worker guard'
fi

# --- 3. a worker spawning a worker ------------------------------------------
new_case 'a worker cannot spawn a worker'
rm -f "$WORK/herdr.log" "$WORK/jev.log" "$WORK/hc.log"
OUT=$(AGENT_SLUG=w1 "$DELEGATE" spawn w2 --paths a.txt --cwd "$PRJ" "write one line in b.txt" 2>&1)
RC=$?
if [ "$RC" -ne 0 ]; then pass "the spawn exits $RC, not 0"; else fail 'a worker spawned a second worker'; fi
if has 'cannot spawn workers'; then pass 'the refusal says what it is'; else fail 'the refusal does not say "cannot spawn workers"' "$OUT"; fi
if has 'ask the boss'; then pass 'it names where the work goes instead'; else fail 'it does not name the boss' "$OUT"; fi
if [ -s "$WORK/herdr.log" ]; then fail 'herdr was called, so a tab may exist' "$(cat "$WORK/herdr.log")"; else pass 'no tab was opened'; fi
if [ -s "$WORK/jev.log" ]; then fail 'jev was asked, so the refusal cost a call' "$(cat "$WORK/jev.log")"; else pass 'no jev call was made'; fi
SLUGS=$(node -e 'try{process.stdout.write(Object.keys(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"))).sort().join(","))}catch{process.stdout.write("unparseable")}' "$SD/delegations.json")
if [ "$SLUGS" = w1 ]; then pass 'no worker was recorded for the refused spawn'; else fail "the record now holds: $SLUGS"; fi

# --- 4. no AGENT_SLUG: the arguments are validated as they were --------------
new_case 'with no AGENT_SLUG a missing slug is still the usage line'
run env -u AGENT_SLUG "$DELEGATE" wait
if [ "$RC" -ne 0 ]; then pass "it exits $RC"; else fail 'a wait with no slug succeeded'; fi
if has 'usage: delegate wait <slug>'; then pass 'the usage line is what it prints'; else fail 'the usage line is gone' "$OUT"; fi
run env -u AGENT_SLUG "$DELEGATE" wait w1 --timeout 1
if has 'usage:'; then fail 'a plain wait for a working worker now prints usage' "$OUT"; else pass 'a plain wait is not refused by the new guard'; fi

# --- 5. the words a worker is handed ----------------------------------------
# `bin/delegate` only runs its dispatcher when it is executed, so sourcing it hands the test the
# real function, not a copy of the sentence.
new_case 'the task text opens with the identity line'
OUT=$(bash -c '. "$1" >/dev/null 2>&1; worker_task_text my-slug /s/spec.md /s/report.md' _ "$DELEGATE" 2>&1)
RC=$?
if [ "$RC" -ne 0 ]; then fail "sourcing bin/delegate failed: $OUT"; fi
FIRST=$(printf '%s\n' "$OUT" | head -n 1)
if [ "$FIRST" = 'You ARE the worker my-slug; never wait for it, never spawn a worker: write your report and stop.' ]; then
	pass 'the first line says which worker this is'
else
	fail "the first line is not the identity line: $FIRST"
fi
if [ "$(printf '%s\n' "$OUT" | sed -n 2p)" = 'Read /s/spec.md and do it. Report to /s/report.md.' ]; then
	pass 'the instruction line is unchanged and second'
else
	fail 'the instruction line moved or changed' "$OUT"
fi

printf '\n-- %d passed, %d failed\n' "$PASS_N" "$FAIL_N"
[ "$FAIL_N" -eq 0 ]
