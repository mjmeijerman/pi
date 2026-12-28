#!/usr/bin/env bash
# Tests that a worker's start task is delivered, verified and recoverable — never a record that
# reads `working` beside an empty pi prompt. The 2026-12-25 spawns stopped during the banner wait
# after writing the delegation record, leaving markup `working`, an empty tab and no worktree; a
# start prompt could also sit as a draft needing Enter. These cases pin:
#
#   1. an interrupted spawn (record pending, live empty pi) is recovered by `status`/`repair` in the
#      tab it already has, never by opening a second tab;
#   2. an empty pi prompt gets the whole task text sent and verified;
#   3. a draft waiting for Enter is submitted with `hc keys <t> enter`, not duplicated by a send;
#   4. a failed send makes `spawn` exit non-zero, records taskDelivery=failed and `list`/`status`
#      report `unsent`, never `working`.
set -uo pipefail
unset AGENT_SLUG

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DELEGATE=${PI_DELIVERY_DELEGATE:-$ROOT/bin/delegate}
SPACE=${PI_DELIVERY_SPACE:-$ROOT/bin/space}
for tool in "$DELEGATE" "$SPACE"; do
	[ -x "$tool" ] || {
		printf 'FATAL: %s is not executable\n' "$tool" >&2
		exit 1
	}
done

WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT
export HOME="$WORK/home"
export PI_SPACE_ROOT="$WORK/root"
export PI_BOSS_ROOT="$WORK/root"
export PI_LEGACY_BOSS_ROOT="$WORK/legacy"
export PI_SPACE_RULES_TEMPLATE="$ROOT/agent/space-rules.md"
mkdir -p "$HOME" "$PI_SPACE_ROOT/bin" "$WORK/stub" "$PI_LEGACY_BOSS_ROOT/state"
export DELEGATE_POLL_SECONDS=0
export PI_TASK_VERIFY_TRIES=2
export PI_TASK_VERIFY_PAUSE=0
export PATH="$WORK/stub:$PI_SPACE_ROOT/bin:/usr/local/bin:/usr/bin:/bin"
export HC_LOG="$WORK/hc.log"
export HERDR_LOG="$WORK/herdr.log"
export HC_GET="$WORK/hc-get.json"
export HC_ON_ENTER="$WORK/hc-on-enter.json"
export HC_ON_SEND="$WORK/hc-on-send.json"
export HC_ON_TABNEW="$WORK/hc-on-tabnew.json"
export HC_SEND_FAIL_FILE="$WORK/hc-send-fail"

cat >"$WORK/stub/herdr-app" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$HERDR_LOG"
case "$1 $2" in
"do tab.new")
	[ -n "${HC_ON_TABNEW:-}" ] && [ -f "$HC_ON_TABNEW" ] && cp "$HC_ON_TABNEW" "$HC_GET"
	printf '{"space":"sp1","tab":"tb2","pane":"p2","terminal":"t2"}\n' ;;
"do space.new") printf '{"space":"sp1","tab":"tb1","pane":"p1","terminal":"t1"}\n' ;;
"do tab.close") printf '{}\n' ;;
"ls "*) printf '{"spaces":[]}\n' ;;
*) printf '{}\n' ;;
esac
STUB
cat >"$WORK/stub/hc" <<'STUB'
#!/usr/bin/env bash
case "$1" in
ls) printf '{"terminals":[{"address":"t2","state":"live"}]}\n' ;;
read) printf 'escape interrupt\n' ;;
get) if [ -f "$HC_GET" ]; then cat "$HC_GET"; else printf '{}\n'; fi ;;
keys)
	printf 'keys %s %s\n' "$2" "$3" >>"$HC_LOG"
	if [ "${3:-}" = enter ] && [ -f "$HC_ON_ENTER" ]; then cp "$HC_ON_ENTER" "$HC_GET"; fi
	exit 0
	;;
send)
	printf 'send %s %s\n' "$2" "$3" >>"$HC_LOG"
	if [ -f "$HC_SEND_FAIL_FILE" ]; then exit 1; fi
	if [ -f "$HC_ON_SEND" ]; then cp "$HC_ON_SEND" "$HC_GET"; fi
	exit 0
	;;
*) printf '{}\n' ;;
esac
STUB
cat >"$WORK/stub/gh" <<'STUB'
#!/usr/bin/env bash
printf '[]\n'
STUB
cat >"$PI_SPACE_ROOT/bin/jev" <<'STUB'
#!/usr/bin/env bash
case "$1" in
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
reset_logs() { rm -f "$HC_LOG" "$HERDR_LOG" "$HC_ON_ENTER" "$HC_ON_SEND" "$HC_ON_TABNEW" "$HC_SEND_FAIL_FILE"; }
record_field() {
	node -e 'const fs=require("fs");let j={};try{j=JSON.parse(fs.readFileSync(process.argv[1],"utf8"))}catch{}const e=j[process.argv[2]]||{};console.log(String(e[process.argv[3]]??""))' "$REC" "$1" "$2"
}

PRJ="$WORK/proj"
mkdir -p "$PRJ"
printf 'x\n' >"$PRJ/a.txt"
"$SPACE" new --name delivery --project "$PRJ" >/dev/null 2>&1
SD="$PI_SPACE_ROOT/state/spaces/delivery"
REC="$SD/delegations.json"
mkdir -p "$SD/reports" "$SD/specs" "$SD/state"

write_pending() {
	local slug=$1 state=${2:-pending}
	printf '# Worker `%s`\n' "$slug" >"$SD/specs/$slug.md"
	printf '{"%s":{"slug":"%s","kind":"tab","space":"sp1","spaceName":"delivery","tab":"tb2","pane":"p2","terminal":"t2","cwd":"%s","mode":"bare","thinking":"low","spec":"%s/specs/%s.md","report":"%s/reports/%s.md","branch":"main","portFirst":3440,"portLast":3449,"taskDelivery":"%s","taskDelivered":false}}\n' \
		"$slug" "$slug" "$PRJ" "$SD" "$slug" "$SD" "$slug" "$state" >"$REC"
}
IDLE_PI='{"state":"live","status":"idle","turn":0,"foreground":{"argv":["pi"]}}'
WORKING_PI='{"state":"live","status":"working","turn":1,"foreground":{"argv":["pi"]}}'
WORKING_OBJ='{"state":"live","status":{"app":"pi","state":"working"},"turn":0,"foreground":{"argv":["pi"]}}'
DRAFT_PI='{"state":"live","status":"idle","turn":0,"foreground":{"argv":["pi"]},"first_message":{"sent":false}}'

# ---------------------------------------------- 1. interrupted spawn recovers in place --
new_case 'an interrupted spawn (record pending, live empty prompt) is not working and recovers in place'
reset_logs
write_pending w-pending
printf '%s\n' "$IDLE_PI" >"$HC_GET"
: >"$HC_SEND_FAIL_FILE"
run "$DELEGATE" list
case $OUT in
*unsent*) pass 'list prints unsent, not working' ;;
*) fail 'list did not print unsent' "$OUT" ;;
esac
if ! grep -q 'do tab.new' "$HERDR_LOG" 2>/dev/null; then pass 'list opened no second tab'; else fail 'list opened a tab' "$(cat "$HERDR_LOG")"; fi
rm -f "$HC_SEND_FAIL_FILE"
reset_logs
printf '%s\n' "$WORKING_PI" >"$HC_ON_SEND"
run "$DELEGATE" repair w-pending
if [ "$RC" -eq 0 ]; then pass 'repair exits 0'; else fail "repair exited $RC" "$OUT"; fi
case $OUT in
*working*) pass 'repair prints working after delivery' ;;
*) fail 'repair did not print working' "$OUT" ;;
esac
if grep -q '^send t2 ' "$HC_LOG" 2>/dev/null; then pass 'repair sent the task into the existing terminal'; else fail 'repair sent nothing' "$(cat "$HC_LOG" 2>/dev/null)"; fi
if ! grep -q 'do tab.new' "$HERDR_LOG" 2>/dev/null; then pass 'repair opened no second tab'; else fail 'repair opened a tab' "$(cat "$HERDR_LOG" 2>/dev/null)"; fi
if [ "$(record_field w-pending taskDelivery)" = delivered ]; then pass 'the record says the task was delivered'; else fail "record taskDelivery=$(record_field w-pending taskDelivery)"; fi

# ---------------------------------------------------- 2. empty prompt gets the task --
new_case 'an empty pi prompt is sent the whole task and verified by status'
reset_logs
write_pending w-empty
printf '%s\n' "$IDLE_PI" >"$HC_GET"
printf '%s\n' "$WORKING_PI" >"$HC_ON_SEND"
run "$DELEGATE" status w-empty
if [ "$OUT" = working ]; then pass 'status recovers then says working'; else fail "status said $OUT" ; fi
if grep -q "Read $SD/specs/w-empty.md and do it" "$HC_LOG" 2>/dev/null && grep -q '^send t2 You ARE the worker w-empty' "$HC_LOG" 2>/dev/null; then
	pass 'the whole task text went to the empty prompt'
else
	fail 'the task text was not sent' "$(cat "$HC_LOG" 2>/dev/null)"
fi
if ! grep -q 'do tab.new' "$HERDR_LOG" 2>/dev/null; then pass 'status opened no second tab'; else fail 'status opened a tab' "$(cat "$HERDR_LOG" 2>/dev/null)"; fi

# ------------------------------------------------------- 3. draft needs Enter --
new_case 'a draft start prompt is submitted with Enter, not duplicated by a send'
reset_logs
write_pending w-draft
printf '%s\n' "$DRAFT_PI" >"$HC_GET"
printf '%s\n' "$WORKING_PI" >"$HC_ON_ENTER"
run "$DELEGATE" repair w-draft
if [ "$RC" -eq 0 ]; then pass 'repair exits 0'; else fail "repair exited $RC" "$OUT"; fi
if grep -q '^keys t2 enter' "$HC_LOG" 2>/dev/null; then pass 'Enter was pressed on the draft'; else fail 'no Enter was pressed' "$(cat "$HC_LOG" 2>/dev/null)"; fi
if ! grep -q '^send ' "$HC_LOG" 2>/dev/null; then pass 'the task was not sent a second time'; else fail 'the task was duplicated by a send' "$(cat "$HC_LOG" 2>/dev/null)"; fi
if [ "$(record_field w-draft taskDelivery)" = delivered ]; then pass 'the record says delivered'; else fail "record taskDelivery=$(record_field w-draft taskDelivery)"; fi

# ------------------------------------------------------------- 4. failed send --
new_case 'a failed send makes spawn fail, records taskDelivery=failed and never reads working'
reset_logs
printf '{}\n' >"$REC"
printf '%s\n' "$IDLE_PI" >"$HC_GET"
: >"$HC_SEND_FAIL_FILE"
run "$DELEGATE" spawn w-fail --paths a.txt --cwd "$PRJ" "write one line in b.txt"
if [ "$RC" -ne 0 ]; then pass "spawn exits $RC, not 0"; else fail 'spawn exited 0 after a failed send' "$OUT"; fi
case $OUT in
*"could not deliver the task to w-fail"*) pass 'the error says delivery failed' ;;
*) fail 'the error does not name the failed delivery' "$OUT" ;;
esac
if [ "$(record_field w-fail taskDelivery)" = failed ]; then pass 'the record says taskDelivery=failed'; else fail "record taskDelivery=$(record_field w-fail taskDelivery)"; fi
if [ "$(record_field w-fail taskDelivered)" = false ]; then pass 'the record says taskDelivered=false'; else fail "record taskDelivered=$(record_field w-fail taskDelivered)"; fi
run "$DELEGATE" status w-fail
if [ "$OUT" = unsent ]; then pass 'status says unsent, not working'; else fail "status said $OUT after failed send"; fi
rm -f "$HC_SEND_FAIL_FILE"
reset_logs
printf '%s\n' "$WORKING_PI" >"$HC_ON_SEND"
run "$DELEGATE" repair w-fail
if [ "$RC" -eq 0 ] && [ "$OUT" = working ]; then pass 'repair delivers later into the same tab'; else fail "repair after failed spawn: rc=$RC out=$OUT"; fi

# ----------------------------------------- 5. status object + tab.new --task already delivered --
new_case 'a status object {app:pi,state:working} is already delivered, with no second send'
reset_logs
write_pending w-statusobj
printf '%s\n' "$WORKING_OBJ" >"$HC_GET"
run "$DELEGATE" repair w-statusobj
if [ "$RC" -eq 0 ] && [ "$OUT" = working ]; then pass 'repair sees the working status object and says working'; else fail "repair rc=$RC out=$OUT"; fi
if ! grep -q '^send ' "$HC_LOG" 2>/dev/null; then pass 'no duplicate hc send'; else fail 'the task was sent a second time' "$(cat "$HC_LOG")"; fi
if [ "$(record_field w-statusobj taskDelivery)" = delivered ]; then pass 'the record says delivered, not failed'; else fail "record taskDelivery=$(record_field w-statusobj taskDelivery)"; fi

new_case 'spawn after tab.new --task already put the task in the working pane sends nothing'
reset_logs
printf '{}\n' >"$REC"
printf '%s\n' "$IDLE_PI" >"$HC_GET"
printf '%s\n' "$WORKING_OBJ" >"$HC_ON_TABNEW"
run "$DELEGATE" spawn w-tabtask --paths a.txt --cwd "$PRJ" "write one line in c.txt"
if [ "$RC" -eq 0 ]; then pass 'spawn exits 0 when tab.new already delivered the task'; else fail "spawn failed: $OUT"; fi
if grep -q '^send ' "$HC_LOG" 2>/dev/null; then fail 'spawn sent the start prompt a second time' "$(cat "$HC_LOG")"; else pass 'exactly zero duplicate sends'; fi
if [ "$(record_field w-tabtask taskDelivery)" = delivered ]; then pass 'the record says delivered'; else fail "record taskDelivery=$(record_field w-tabtask taskDelivery)"; fi

new_case 'an idle status object becomes working on send: exactly one send, delivered'
reset_logs
write_pending w-idleobj
printf '%s\n' '{"state":"live","status":{"app":"pi","state":"idle"},"turn":0,"foreground":{"argv":["pi"]}}' >"$HC_GET"
printf '%s\n' "$WORKING_PI" >"$HC_ON_SEND"
run "$DELEGATE" repair w-idleobj
if grep -q '^send ' "$HC_LOG" 2>/dev/null && [ "$(grep -c '^send ' "$HC_LOG")" = 1 ]; then pass 'the task is sent exactly once'; else fail 'expected exactly one send' "$(cat "$HC_LOG" 2>/dev/null)"; fi
if [ "$(record_field w-idleobj taskDelivery)" = delivered ]; then pass 'the record says delivered after the witnessed turn'; else fail "record taskDelivery=$(record_field w-idleobj taskDelivery)"; fi

new_case 'agent-pane pane_task_probe treats a status object working as delivered without a send'
reset_logs
printf '{"p-obj":{"slug":"p-obj","terminal":"t2","spec":"%s/specs/p-obj.md","taskDelivery":"pending"}}\n' "$SD" >"$WORK/agent-panes.json"
printf '%s\n' "$WORKING_OBJ" >"$HC_GET"
OUT=$(STATE="$WORK/agent-panes.json" "$ROOT/scripts/agent-pane.sh" list 2>&1)
RC=$?
if [ "$RC" -eq 0 ]; then pass 'agent-pane list exits 0'; else fail "agent-pane list rc=$RC: $OUT"; fi
if ! grep -q '^send ' "$HC_LOG" 2>/dev/null; then pass 'the pane task is not sent a second time'; else fail 'agent-pane duplicated the task' "$(cat "$HC_LOG")"; fi
delivery=$(node -e 'const fs=require("fs");let j={};try{j=JSON.parse(fs.readFileSync(process.argv[1],"utf8"))}catch{};process.stdout.write(String((j["p-obj"]||{}).taskDelivery||""))' "$WORK/agent-panes.json")
if [ "$delivery" = delivered ]; then pass 'the pane record says delivered'; else fail "pane record says '$delivery'"; fi

printf '\n%s passed, %s failed\n' "$PASS_N" "$FAIL_N"
[ "$FAIL_N" -eq 0 ]
