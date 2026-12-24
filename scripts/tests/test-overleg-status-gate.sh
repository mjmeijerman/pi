#!/usr/bin/env bash
# Tests for bin/overleg-inbox: the trusted local inbox and signed envelope for internal status
# messages to the Overleg tab.
#
# Cases: send stores a local record and delivers one signed envelope to the Overleg terminal via
# hc send; list/show are consultable in text and --json; the per-space key is mode 600 and never
# printed; delivery can be skipped with --no-deliver; a missing Overleg terminal refuses after
# storing; registered senders (roles and delegation workers) pass, unknown senders/kinds/statuses/
# spaces fail with exit 2 and missing records exit 1.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
INBOX="$ROOT/bin/overleg-inbox"
WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT
export HOME="$WORK/home"
export PI_SPACE_ROOT="$WORK/root"
export HC_LOG="$WORK/hc.log"
export HC_SEND="$WORK/hc.send"
mkdir -p "$HOME" "$WORK/root/state/spaces/demo" "$WORK/root/state/spaces/bare" "$WORK/stub"
PATH="$WORK/stub:$PATH"
export PATH

cat >"$WORK/stub/hc" <<'STUB'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"${HC_LOG:-/dev/null}"
case $1 in
ls) printf '{"terminals":[{"terminal":"t-Overleg","tab":"tb-Overleg","where":"demo / Overleg"}]}\n' ;;
send)
	printf '%s|%s\n' "$2" "$3" >>"${HC_SEND:-/dev/null}"
	exit 0
	;;
*) exit 0 ;;
esac
STUB
chmod +x "$WORK/stub/hc"
printf '{"name":"demo","project":"/tmp/demo","overleg":"Overleg","overleg_tab":"tb-Overleg","overleg_terminals":["t-Overleg"]}\n' >"$WORK/root/state/spaces/demo/space.json"
printf '{"w1":{"slug":"w1","spaceName":"demo"}}\n' >"$WORK/root/state/spaces/demo/delegations.json"
printf '{"name":"bare","project":"/tmp/bare"}\n' >"$WORK/root/state/spaces/bare/space.json"

PASS_N=0
FAIL_N=0
CASE=""
new_case() {
	CASE="$1"
	printf '\n== %s\n' "$CASE"
}
ok() {
	PASS_N=$((PASS_N + 1))
	printf 'ok   %s\n' "$1"
}
no() {
	FAIL_N=$((FAIL_N + 1))
	printf 'FAIL %s: %s\n' "$CASE" "$1"
}
check() {
	if eval "$2"; then ok "$1"; else no "$1"; fi
}

# fails_with <expected-rc> <label> <command...>
fails_with() {
	local want=$1 label=$2 rc
	shift 2
	"$@" >"$WORK/out" 2>"$WORK/err"
	rc=$?
	if [ "$rc" = "$want" ]; then ok "$label (exit $rc)"; else no "$label: expected exit $want, got $rc: $(cat "$WORK/err")"; fi
}

new_case "send stores a record and delivers a signed envelope to the Overleg terminal"
OUT=$(PI_SPACE_ROOT="$WORK/root" "$INBOX" send demo receipt werk-boss "taak klaar" --json)
check "send --json succeeds and reports delivered" 'printf "%s" "$OUT" | grep -q "\"delivered\":true"'
check "delivery targets the Overleg terminal" 'printf "%s" "$OUT" | grep -q "\"terminal\":\"t-Overleg\""'
ID=$(printf '%s' "$OUT" | node -e 'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>process.stdout.write(JSON.parse(s).id))')
ENVELOPE=$(printf '%s' "$OUT" | node -e 'let s="";process.stdin.on("data",c=>s+=c).on("end",()=>process.stdout.write(JSON.parse(s).envelope))')
check "the stored record exists in overleg-inbox.jsonl" 'grep -qF "$ID" "$WORK/root/state/spaces/demo/overleg-inbox.jsonl"'
check "hc send received the signed envelope on t-Overleg" 'grep -qF "t-Overleg|$ENVELOPE" "$HC_SEND"'
check "the envelope carries the v1 prefix" 'printf "%s" "$ENVELOPE" | grep -q "^overleg-inbox:v1:"'
check "the per-space key is mode 600" '[ "$(stat -c %a "$WORK/root/state/spaces/demo/overleg-inbox.key")" = 600 ]'
KEY=$(cat "$WORK/root/state/spaces/demo/overleg-inbox.key")
check "send output never prints the secret" '! printf "%s" "$OUT" | grep -qF "$KEY"'
ENTRIES=$(wc -l <"$HC_SEND")
new_case "--no-deliver stores without touching hc"
OUT2=$(PI_SPACE_ROOT="$WORK/root" "$INBOX" send demo receipt guard "stil" --json --no-deliver)
check "--no-deliver reports stored, not delivered" 'printf "%s" "$OUT2" | grep -q "\"delivered\":false"'
check "hc send count did not grow" '[ "$(wc -l <"$HC_SEND")" = "$ENTRIES" ]'

new_case "list and show consult the local store"
LIST=$(PI_SPACE_ROOT="$WORK/root" "$INBOX" list demo)
check "list prints the record and pending status" 'printf "%s" "$LIST" | grep -qF "$ID" && printf "%s" "$LIST" | grep -q "receipt  pending  werk-boss  taak klaar"'
LIST_JSON=$(PI_SPACE_ROOT="$WORK/root" "$INBOX" list demo --status pending --json)
check "list --json returns both pending records" '[ "$(printf "%s" "$LIST_JSON" | node -e '\''let s="";process.stdin.on("data",c=>s+=c).on("end",()=>process.stdout.write(String(JSON.parse(s).length)))'\'')" = 2 ]'
SHOW=$(PI_SPACE_ROOT="$WORK/root" "$INBOX" show demo "$ID")
check "show prints the record fields" 'printf "%s" "$SHOW" | grep -q "^kind: receipt$" && printf "%s" "$SHOW" | grep -q "^text: taak klaar$"'
SHOW_JSON=$(PI_SPACE_ROOT="$WORK/root" "$INBOX" show demo "$ID" --json)
check "show --json returns the record by id" '[ "$(printf "%s" "$SHOW_JSON" | node -e '\''let s="";process.stdin.on("data",c=>s+=c).on("end",()=>process.stdout.write(JSON.parse(s).id))'\'')" = "$ID" ]'

new_case "progress records carry ref/state and filter by kind"
PROG=$(PI_SPACE_ROOT="$WORK/root" "$INBOX" send demo progress worker:w1 "bezig" --ref job-1 --state done --no-deliver --json)
check "progress accepts a registered worker sender and state" 'printf "%s" "$PROG" | grep -q "\"state\":\"done\""'
ONLY_PROGRESS=$(PI_SPACE_ROOT="$WORK/root" "$INBOX" list demo --kind progress --json)
check "list --kind progress returns only that record" '[ "$(printf "%s" "$ONLY_PROGRESS" | node -e '\''let s="";process.stdin.on("data",c=>s+=c).on("end",()=>{const a=JSON.parse(s);process.stdout.write(String(a.length)+":"+a[0].sender)})'\'')" = "1:worker:w1" ]'
FILTERED=$(PI_SPACE_ROOT="$WORK/root" "$INBOX" list demo --status handled --json)
check "no record is handled by the CLI" '[ "$(printf "%s" "$FILTERED" | node -e '\''let s="";process.stdin.on("data",c=>s+=c).on("end",()=>process.stdout.write(String(JSON.parse(s).length)))'\'')" = 0 ]'

new_case "delivery refuses when the space has no Overleg terminal, after storing"
fails_with 1 "send without a live Overleg terminal exits 1" env PI_SPACE_ROOT="$WORK/root" "$INBOX" send bare receipt guard "x"
check "the record was still stored" 'grep -qF "receipt" "$WORK/root/state/spaces/bare/overleg-inbox.jsonl"'
check "the refusal says not delivered" 'grep -q "not delivered" "$WORK/err"'

new_case "error paths name the bad input and exit 2 (1 for missing records)"
fails_with 2 "no arguments prints usage" env PI_SPACE_ROOT="$WORK/root" "$INBOX"
fails_with 2 "unknown command exits 2" env PI_SPACE_ROOT="$WORK/root" "$INBOX" nope
fails_with 2 "invalid space slug exits 2" env PI_SPACE_ROOT="$WORK/root" "$INBOX" send bad_name receipt guard x
check "the refusal names the invalid space" 'grep -q "invalid space name" "$WORK/err"'
fails_with 1 "unknown space exits 1" env PI_SPACE_ROOT="$WORK/root" "$INBOX" send missing receipt guard x
check "the refusal names the missing space" 'grep -q "no such space" "$WORK/err"'
fails_with 2 "unknown kind exits 2" env PI_SPACE_ROOT="$WORK/root" "$INBOX" send demo nope guard x
check "the refusal lists the five kinds" 'grep -q "receipt, progress, pr, error or decision_question" "$WORK/err"'
fails_with 2 "unregistered worker sender exits 2" env PI_SPACE_ROOT="$WORK/root" "$INBOX" send demo receipt worker:ghost x
check "the refusal names the unregistered sender" 'grep -q "not a registered internal identity" "$WORK/err"'
fails_with 2 "empty text exits 2" env PI_SPACE_ROOT="$WORK/root" "$INBOX" send demo receipt guard "   "
fails_with 2 "state on a non-progress kind exits 2" env PI_SPACE_ROOT="$WORK/root" "$INBOX" send demo receipt guard x --state done
fails_with 2 "unknown progress state exits 2" env PI_SPACE_ROOT="$WORK/root" "$INBOX" send demo progress guard x --state wat
fails_with 2 "unknown option exits 2" env PI_SPACE_ROOT="$WORK/root" "$INBOX" send demo receipt guard x --bogus
fails_with 2 "unknown list kind exits 2" env PI_SPACE_ROOT="$WORK/root" "$INBOX" list demo --kind nope
fails_with 2 "unknown list status exits 2" env PI_SPACE_ROOT="$WORK/root" "$INBOX" list demo --status nope
fails_with 1 "show of a missing record exits 1" env PI_SPACE_ROOT="$WORK/root" "$INBOX" show demo oi-missing
check "the missing-record refusal names the id" 'grep -q "no such record oi-missing" "$WORK/err"'

printf '\n%d passed, %d failed\n' "$PASS_N" "$FAIL_N"
[ "$FAIL_N" -eq 0 ]
