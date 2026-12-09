#!/usr/bin/env bash
# Tests for `delegate next <slug>`: the harness printing the next step instead of the reader guessing.
#
# Why these exist: `bin/delegate` grew thirteen verbs, and four of the harness's bugs in one day were
# the Boss picking one by reading a state word in prose -- a notice advised `delegate restart` (not a
# verb), a `tell` refused a worker whose tab `hc ls` listed live, a `close` refused a worker whose
# `wipe --skip` was already recorded, and a worker killed mid-turn burnt its slug forever because
# nothing could close it. Each was the same shape: the legal combinations lived in the Boss's memory,
# not in the tool. So:
#
#   1. `working` hands over `delegate wait <slug> --forever`;
#   2. `reported` hands over `delegate finish <slug>`;
#   3. `gone` with no report and no decision hands over `delegate wipe <slug> --skip "<why>"`, and
#      running exactly that advice ends with a `close` that goes through;
#   4. `closed` prints `nothing: closed <when>` and exits 0, and a slug nothing names prints the
#      error and exits 2 (an answer, and a typo, are not the same thing);
#   5. every `delegate <verb>` a notification names, in all six states, is a verb the usage line
#      lists -- and the notification says exactly what `next` says;
#   6. `tell` gates on the terminal, not the word: a `reported` worker whose tab is live is told, and
#      a finished tab refuses with what herdr said and `delegate next <slug>` beside it;
#   7. `close` on a recorded `--skip` prints that decision's own line and goes through;
#   8. `spawn` reuses a closed slug, records `attempt: 2`, and leaves the closed record in place.
#
# Everything runs against stubs in $WORK: no network, no herdr, nothing written outside $WORK.
set -uo pipefail
# Not a worker's own suite: `spawn`, `close` and `wait` are the boss's side of all three.
unset AGENT_SLUG

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DELEGATE="$ROOT/bin/delegate"
SPACE="$ROOT/bin/space"
[ -x "$DELEGATE" ] || {
	printf 'FATAL: %s is not executable\n' "$DELEGATE" >&2
	exit 1
}
for prog in node bash git; do
	command -v "$prog" >/dev/null 2>&1 || {
		printf 'FATAL: %s is not on PATH\n' "$prog" >&2
		exit 1
	}
done

WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT
export HOME="$WORK/home"
export PI_SPACE_ROOT="$WORK/root"
export PI_BOSS_ROOT="$WORK/root"
export PI_SPACE_RULES_TEMPLATE="$ROOT/agent/space-rules.md"
export DELEGATE_NO_REAP=1
export DELEGATE_POLL_SECONDS=0
mkdir -p "$HOME" "$WORK/stub" "$PI_SPACE_ROOT/bin" "$WORK/proj" \
	"$PI_SPACE_ROOT/state/spaces/demo/specs" "$PI_SPACE_ROOT/state/spaces/demo/reports" \
	"$PI_SPACE_ROOT/state/spaces/demo/state"

# herdr's answer, switched per case by HC_ANSWER: a live tab, a killed one, another address, or
# nothing at all. `hc read` is how `spawn` witnesses a start, so it answers the banner at once.
cat >"$WORK/stub/hc" <<'STUB'
#!/usr/bin/env bash
case $1 in
read) printf 'escape interrupt\n'; exit 0 ;;
send)
	printf '%s\t%s\n' "$2" "$3" >>"${HC_SENT:-/dev/null}"
	exit 0
	;;
esac
case ${HC_ANSWER:-live} in
live) printf '{"terminals":[{"address":"t1","state":"live"},{"address":"t-boss","state":"idle"}]}\n' ;;
killed) printf '{"terminals":[{"address":"t1","state":"finished","reason":"killed"},{"address":"t-boss","state":"idle"}]}\n' ;;
*) printf '{}\n' ;;
esac
STUB
chmod +x "$WORK/stub/hc"
# spawn asks jev for mode, route and thinking before it starts anything.
cat >"$PI_SPACE_ROOT/bin/jev" <<'STUB'
#!/usr/bin/env bash
case "$1" in
plan) printf '{"mode":"bare","route":"remote","thinking":"medium","reason":"stub jev","answered":{"mode":"bare","route":"remote","thinking":"medium"}}\n' ;;
*) printf '{}\n' ;;
esac
STUB
chmod +x "$PI_SPACE_ROOT/bin/jev"
printf '#!/usr/bin/env bash\nexit 0\n' >"$PI_SPACE_ROOT/bin/pi-bare"
chmod +x "$PI_SPACE_ROOT/bin/pi-bare"
# herdr-app: a tab close flips a flag, so the close is observed through the next `ls` rather than
# trusted from an exit code.
cat >"$WORK/herdr-app" <<STUB
#!/usr/bin/env bash
FLAG="$WORK/tab-closed"
case "\$1 \$2" in
"do tab.close") : >"\$FLAG" ;;
esac
if [ "\$1" = ls ]; then
	if [ -e "\$FLAG" ]; then
		printf '{"spaces":[{"id":"sp1","tabs":[{"id":"tb-boss","name":"Boss"}]}]}\n'
	else
		printf '{"spaces":[{"id":"sp1","tabs":[{"id":"tb-boss","name":"Boss"},{"id":"tb1","name":"w1"}]}]}\n'
	fi
	exit 0
fi
case "\$1 \$2" in
"do space.new") printf '{"space":"sp1","tab":"tb-boss","pane":"p-boss","terminal":"t-boss"}\n' ;;
"do tab.new") printf '{"space":"sp1","tab":"tb1","pane":"p1","terminal":"t1"}\n' ;;
*) printf '{}\n' ;;
esac
STUB
chmod +x "$WORK/herdr-app"
export PATH="$WORK/stub:$WORK:$PI_SPACE_ROOT/bin:$PATH"
export HC_ANSWER=live

SD="$PI_SPACE_ROOT/state/spaces/demo"
SPEC="$SD/specs/w1.md"
REPORT="$SD/reports/w1.md"
DECISIONS="$SD/state/decisions.jsonl"
printf '# Worker w1\n\nMission: test fixture\n' >"$SPEC"
cat >"$SD/space.json" <<JSON
{"name":"demo","id":"sp1","kind":"project","project":"$WORK/proj","git":false,"terminals":[],"tabs":[]}
JSON

write_record() {
	cat >"$SD/delegations.json" <<JSON
{"w1":{"slug":"w1","kind":"tab","space":"sp1","spaceName":"demo","tab":"tb1","terminal":"t1","cwd":"$WORK/proj","mode":"sandboxed","thinking":"low","spec":"$SPEC","report":"$REPORT"}}
JSON
}
write_report() {
	cat >"$REPORT" <<'MD'
# Worker w1

Mission: test fixture

## Evidence

Command: true

Output (last 20 lines):

```
ok
```

## Thrown away

nothing
MD
}
write_skip() { # <reason>
	printf '{"timestamp":"2026-12-08T00:00:00.000Z","command":"wipe","decision":"skipped","reason":"%s","slug":"w1"}\n' "$1" >"$DECISIONS"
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
word() { OUT=$("$@" 2>"$WORK/err"); RC=$?; ERR=$(cat "$WORK/err"); }
both() { OUT=$("$@" 2>&1); RC=$?; ERR=$OUT; }
has() { case $OUT in *"$1"*) return 0 ;; esac; return 1; }
has_err() { case $ERR in *"$1"*) return 0 ;; esac; return 1; }
reset() {
	write_record
	rm -f "$REPORT" "$DECISIONS" "$PI_SPACE_ROOT/state/decisions.jsonl" "$WORK/tab-closed" \
		"$PI_SPACE_ROOT/state/delegations.json" "$SD/state/delegations.closed.json"
}

# ---------------------------------------- 1. working hands over the wait --
new_case 'a working worker is handed the wait'
reset
HC_ANSWER=live word "$DELEGATE" next w1
if [ "$RC" -eq 0 ]; then pass 'it exits 0'; else fail "it exited $RC" "$OUT" "$ERR"; fi
if has 'delegate wait w1 --forever'; then pass 'the line is delegate wait w1 --forever'; else fail 'the line is not the wait' "$OUT"; fi
if [ "$(printf '%s' "$OUT" | wc -l)" -eq 0 ] 2>/dev/null || [ "$OUT" = "$(printf '%s' "$OUT" | head -n 1)" ]; then
	pass 'it prints one line'
else
	fail 'it printed more than one line' "$OUT"
fi

# ---------------------------------------- 2. reported hands over the finish --
new_case 'a reported worker is handed the finish'
reset
write_report
HC_ANSWER=killed word "$DELEGATE" next w1
if [ "$RC" -eq 0 ]; then pass 'it exits 0'; else fail "it exited $RC" "$OUT" "$ERR"; fi
if has 'delegate finish w1'; then pass 'the line is delegate finish w1'; else fail 'the line is not the finish' "$OUT"; fi

# ---------------------------------------- 3. gone hands over the wipe, then close --
new_case 'a gone worker with no report and no decision is handed wipe --skip'
reset
HC_ANSWER=killed word "$DELEGATE" next w1
if has 'delegate wipe w1 --skip'; then pass 'the line is delegate wipe w1 --skip'; else fail 'the line is not the wipe' "$OUT"; fi
if has 'delegate close'; then fail 'it hands close before the decision is recorded' "$OUT"; else pass 'it does not hand close yet'; fi
# The advice has to work, not just read well: the skip it asks for, then the close it names.
HC_ANSWER=killed both "$DELEGATE" wipe w1 --skip 'killed mid-turn, landed nothing'
if [ "$RC" -eq 0 ]; then pass 'the wipe --skip it names runs'; else fail "the wipe failed (exit $RC)" "$OUT"; fi
HC_ANSWER=killed word "$DELEGATE" next w1
if has 'delegate close w1'; then pass 'the recorded decision moves the line on to close'; else fail 'the line did not move on after the wipe' "$OUT"; fi

# ---------------------------------------- 4. closed is nothing, unknown is exit 2 --
new_case 'a closed worker prints nothing and an unknown slug exits 2'
reset
write_skip 'killed mid-turn, landed nothing'
HC_ANSWER=killed both "$DELEGATE" close w1
if [ "$RC" -eq 0 ]; then pass 'the close went through'; else fail "the close refused (exit $RC)" "$OUT"; fi
HC_ANSWER=killed word "$DELEGATE" next w1
if [ "$RC" -eq 0 ]; then pass 'next on a closed slug exits 0'; else fail "it exited $RC" "$OUT" "$ERR"; fi
if has 'nothing: closed'; then pass 'it prints nothing: closed <when>'; else fail 'it did not print the closed line' "$OUT"; fi
case $OUT in
*nothing:*[0-9]*) pass 'the line carries a date, not a blank' ;;
*) fail 'the closed line carries no date' "$OUT" ;;
esac
if [ -s "$SD/state/delegations.closed.json" ]; then pass 'the closed record is kept for its history'; else fail 'no closed record was written' "$OUT"; fi
write_record
HC_ANSWER=killed both "$DELEGATE" next nosuchslug
if [ "$RC" -eq 2 ]; then pass 'an unknown slug exits 2'; else fail "an unknown slug exited $RC" "$OUT"; fi
if has 'unknown slug'; then pass 'it says which slug it does not know'; else fail 'the error does not name the slug' "$OUT"; fi

# ---------------------------------------- 5. every notice names a verb that exists --
new_case 'notifications name only verbs the usage line lists'
USAGE_VERBS=$(sed -n 's/^#   delegate \([a-z][a-z-]*\).*/\1/p' "$DELEGATE" | sort -u | paste -sd' ' -)
if [ -n "$USAGE_VERBS" ]; then pass "the usage line lists: $USAGE_VERBS"; else fail 'no verbs read from the usage line'; fi
notify() { # <slug> <word>
	bash -c '{ . "$1" >/dev/null 2>&1; }; use_space demo >/dev/null 2>&1; notify_text "$2" "$3" demo' _ "$DELEGATE" "$1" "$2"
}
verbs_named() { printf '%s' "$1" | grep -oE 'delegate [a-z][a-z-]*' | sed 's/^delegate //' | sort -u; }
check_verbs() { # <word> <text>
	local v bad=""
	for v in $(verbs_named "$2"); do
		case " $USAGE_VERBS " in *" $v "*) ;; *) bad="$bad $v" ;; esac
	done
	if [ -z "$bad" ]; then pass "$1 names only real verbs: $(verbs_named "$2" | paste -sd' ' -)"; else fail "$1 names a verb that does not exist:$bad" "$2"; fi
}
# The six states a notice can be about: working, reported, gone without a report, gone with one,
# closed, and an unaskable herdr.
reset
working_text=$(notify w1 working)
check_verbs working "$working_text"
case $working_text in *"$(HC_ANSWER=live "$DELEGATE" next w1 2>/dev/null)"*) pass 'working: the notice is the line next prints' ;; *) fail 'working: the notice and next disagree' "$working_text" ;; esac
write_report
reported_text=$(notify w1 reported)
check_verbs reported "$reported_text"
case $reported_text in *"$(HC_ANSWER=killed "$DELEGATE" next w1 2>/dev/null)"*) pass 'reported: the notice is the line next prints' ;; *) fail 'reported: the notice and next disagree' "$reported_text" ;; esac
rm -f "$REPORT"
gone_text=$(notify w1 gone)
check_verbs gone "$gone_text"
case $gone_text in *"$(HC_ANSWER=killed "$DELEGATE" next w1 2>/dev/null)"*) pass 'gone: the notice is the line next prints' ;; *) fail 'gone: the notice and next disagree' "$gone_text" ;; esac
write_report
gone_written=$(notify w1 gone)
check_verbs gone_written "$gone_written"
case $gone_written in *'delegate wipe w1'*) pass 'gone with a report is handed the wipe step itself' ;; *) fail 'gone with a report is not handed the wipe' "$gone_written" ;; esac
case $gone_written in *'--skip'*) fail 'a written report is offered --skip' "$gone_written" ;; *) pass 'a written report is not skipped over' ;; esac
HC_ANSWER=killed both "$DELEGATE" close w1
closed_text=$(notify w1 closed)
check_verbs closed "$closed_text"
if [ -z "$(verbs_named "$closed_text")" ]; then pass 'closed: the notice names no command at all'; else fail 'closed: the notice still names a command' "$closed_text"; fi
write_record
unknown_text=$(notify w1 unknown)
check_verbs unknown "$unknown_text"

# ---------------------------------------- 6. tell gates on the terminal --
new_case 'tell sends to a reported worker whose tab is live'
reset
write_report
mkdir -p "$WORK/stub-live-only"
cat >"$WORK/stub-live-only/hc" <<STUB
#!/usr/bin/env bash
case \$1 in
send) printf '%s\n' "\$3" >>"$WORK/sent-to-tab"; exit 0 ;;
read) printf 'escape interrupt\n'; exit 0 ;;
esac
printf '{"terminals":[{"address":"t1","state":"idle"}]}\n'
STUB
chmod +x "$WORK/stub-live-only/hc"
rm -f "$WORK/sent-to-tab"
PATH="$WORK/stub-live-only:$WORK:$PI_SPACE_ROOT/bin:$PATH" both "$DELEGATE" tell w1 "the check is red: stop and fix it"
if [ "$RC" -eq 0 ]; then pass 'a reported worker with a live tab is told'; else fail "tell refused it (exit $RC)" "$OUT"; fi
if grep -q 'stop and fix it' "$WORK/sent-to-tab" 2>/dev/null; then pass 'the message reached the terminal'; else fail 'nothing reached the terminal' "$(cat "$WORK/sent-to-tab" 2>/dev/null)"; fi

new_case 'tell refuses a finished tab and names what to run instead'
reset
write_report
HC_ANSWER=killed both "$DELEGATE" tell w1 "the check is red"
if [ "$RC" -ne 0 ]; then pass 'it refuses'; else fail 'it sent to a finished terminal' "$OUT"; fi
if has 'finished'; then pass 'the refusal quotes what herdr said'; else fail 'the refusal quotes no evidence' "$OUT"; fi
if has "delegate next w1"; then pass 'the refusal names delegate next'; else fail 'the refusal names no next step' "$OUT"; fi

# ---------------------------------------- 7. close prints the decision it stood on --
new_case 'close on a recorded skip prints that decision line'
reset
write_skip 'the tab died before it wrote anything down'
HC_ANSWER=killed both "$DELEGATE" close w1
if [ "$RC" -eq 0 ]; then pass 'the close goes through'; else fail "the close refused (exit $RC)" "$OUT"; fi
if has 'the tab died before it wrote anything down'; then pass 'the close prints the recorded reason'; else fail 'the close does not print the reason it stood on' "$OUT"; fi

# ---------------------------------------- 8. a closed slug can be spawned again --
new_case 'spawn reuses the slug of a closed worker'
reset
export HC_SENT="$WORK/hc-sent"
both "$DELEGATE" spawn re1 --space demo --cwd "$WORK/proj" --paths re1.txt "do one thing and stop"
if [ "$RC" -eq 0 ]; then pass 'the first attempt spawns'; else fail "the spawn failed (exit $RC)" "$OUT"; fi
RD="$SD"
cat >"$RD/reports/re1.md" <<'MD'
# Worker re1

Mission: test fixture

## Evidence

Command: true

Output (last 20 lines):

```
ok
```
MD
HC_ANSWER=killed both "$DELEGATE" wipe re1 --skip 'killed mid-turn, landed nothing'
if [ "$RC" -eq 0 ]; then pass 'its wipe skip is recorded'; else fail "the wipe failed (exit $RC)" "$OUT"; fi
HC_ANSWER=killed both "$DELEGATE" close re1
if [ "$RC" -eq 0 ]; then pass 'the first attempt closes'; else fail "the close refused (exit $RC)" "$OUT"; fi
both "$DELEGATE" spawn re1 --space demo --cwd "$WORK/proj" --paths re1.txt "do one thing and stop"
if [ "$RC" -eq 0 ]; then pass 'the slug spawns again'; else fail "the reuse was refused (exit $RC)" "$OUT"; fi
if has "reusing slug 're1' (attempt 2)"; then pass 'it says it is reusing the slug as attempt 2'; else fail 'the reuse is silent' "$OUT"; fi
att=$(node -e 'const fs=require("fs");const j=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));process.stdout.write(String((j.re1||{}).attempt||""));' "$RD/delegations.json" 2>/dev/null)
if [ "$att" = 2 ]; then pass 'the new record carries attempt: 2'; else fail "the record's attempt is '$att', not 2" "$(cat "$RD/delegations.json" 2>/dev/null)"; fi
if node -e 'const fs=require("fs");const j=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));process.exit(j.re1&&j.re1.closedAt?0:1);' "$RD/state/delegations.closed.json" 2>/dev/null; then
	pass 'the closed record stays for its history'
else
	fail 'the closed record was dropped on reuse' "$(cat "$RD/state/delegations.closed.json" 2>/dev/null)"
fi

printf '\n%d passed, %d failed\n' "$PASS_N" "$FAIL_N"
[ "$FAIL_N" -eq 0 ]
