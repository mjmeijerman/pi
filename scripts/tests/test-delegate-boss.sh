#!/usr/bin/env bash
# Tests for `delegate boss`: the enforced Overleg -> Werk-Boss handoff.
#
# Cases: the unique live Werk-Boss of the current space is found from the space record role and
# `hc ls --all --json` even with zero workers and an idle/done Boss; every refusal fails closed and
# sends nothing (no live Boss, finished/unreachable, ambiguous, wrong space/role, missing hc, bad
# explicit metadata); success requires a verified receipt, not just `hc send` exit 0; the one
# explicit cross-space Overleg-to-Overleg handoff validates target space and role and carries
# kind/thread/max-hop. No network, desktop app or pi: `hc` is a stub.
set -uo pipefail
unset AGENT_SLUG PI_SPACE_ROLE PI_CONTEXT_ROLE

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DELEGATE=${PI_BOSS_DELEGATE:-$ROOT/bin/delegate}
[ -x "$DELEGATE" ] || {
	printf 'FATAL: %s is not executable\n' "$DELEGATE" >&2
	exit 1
}

WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT
export HOME="$WORK/home"
export PI_SPACE_ROOT="$WORK/root"
export PI_BOSS_ROOT="$WORK/root"
export PI_LEGACY_BOSS_ROOT="$WORK/legacy"
export PI_SPACE_RULES_TEMPLATE="$ROOT/agent/space-rules.md"
export PATH="$WORK/stub:$PATH"
export HC_SENT="$WORK/hc-sent"
export HC_LIVE="$WORK/hc-live"
export HC_GET="$WORK/hc-get.json"
export HC_ON_SEND="$WORK/hc-on-send.json"
export HC_READ="$WORK/hc-read.txt"
export PI_BOSS_VERIFY_TRIES=2
export PI_BOSS_VERIFY_PAUSE=0
mkdir -p "$HOME" "$WORK/stub" "$WORK/legacy/state" "$WORK/nohc"
: >"$HC_SENT"
: >"$HC_LIVE"
: >"$HC_READ"

SD="$PI_SPACE_ROOT/state/spaces"
mkdir -p "$SD/harness" "$SD/other" "$SD/bare" "$SD/handle" "$WORK/proj-harness" "$WORK/proj-other" "$WORK/proj-handle"

cat >"$WORK/stub/hc" <<'STUB'
#!/usr/bin/env bash
case "$1" in
ls)
	printf '{"terminals":['
	first=1
	if [ -f "${HC_LIVE:-/nonexistent}" ]; then
		while IFS='|' read -r term tab name state extra; do
			[ -n "$term" ] || continue
			[ "$first" = 1 ] || printf ','
			first=0
			printf '{"terminal":"%s","tab":"%s","name":"%s"' "$term" "$tab" "$name"
			[ -z "${state:-}" ] || printf ',"state":"%s"' "$state"
			[ -z "${extra:-}" ] || printf ',%s' "$extra"
			printf '}'
		done <"$HC_LIVE"
	fi
	printf ']}\n'
	;;
get)
	if [ -f "${HC_GET:-/nonexistent}" ]; then cat "$HC_GET"; else printf '{"state":"live","status":{"app":"pi","state":"idle"},"turn":0}\n'; fi
	;;
read)
	if [ -f "${HC_READ:-/nonexistent}" ]; then cat "$HC_READ"; fi
	;;
send)
	printf '%s|%s\n' "${2:-}" "${3:-}" >>"${HC_SENT:-/dev/null}"
	[ "${HC_FAIL_SEND:-0}" = 1 ] && exit 1
	[ -n "${HC_ON_SEND:-}" ] && [ -f "$HC_ON_SEND" ] && cp "$HC_ON_SEND" "$HC_GET"
	exit 0
	;;
*) printf '{}\n' ;;
esac
STUB
chmod +x "$WORK/stub/hc"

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
# run_in <proj> <command…> -- cwd is the project, env as given by caller.
run_in() {
	local proj=$1
	shift
	OUT=$(cd "$proj" && "$@" 2>&1)
	RC=$?
}
sent_n() { grep -c . "$HC_SENT" 2>/dev/null || true; }
sent_term() { cut -d'|' -f1 "$HC_SENT" 2>/dev/null | tail -n 1; }
sent_text() { cut -d'|' -f2- "$HC_SENT" 2>/dev/null | tail -n 1; }
live() { printf '%s|%s|%s|%s|%s\n' "$1" "$2" "$3" "$4" "${5:-}" >>"$HC_LIVE"; }
reset_case() {
	: >"$HC_SENT"
	: >"$HC_LIVE"
	: >"$HC_READ"
	unset HC_FAIL_SEND
	rm -f "$HC_ON_SEND"
	printf '%s\n' "$IDLE_PI" >"$HC_GET"
}
space_rec() {
	local slug=$1 project=$2 tab=$3 terms=$4 extra=${5:-}
	SLUG=$slug PROJECT=$project UBERTAB=$tab TERMS=$terms EXTRA=$extra node -e '
		const fs = require("fs");
		const r = {
			name: process.env.SLUG, id: "spa-" + process.env.SLUG, kind: "project",
			project: process.env.PROJECT, git: false, created: "2026-01-01T00:00:00.000Z",
			boss: "Boss", boss_argv: [], uberboss_tab: process.env.UBERTAB,
			terminals: JSON.parse(process.env.TERMS),
		};
		if (process.env.EXTRA) {
			try { Object.assign(r, JSON.parse(process.env.EXTRA)); } catch {}
		}
		fs.writeFileSync(process.argv[1], JSON.stringify(r, null, 2) + "\n");
	' "$SD/$slug/space.json"
}

IDLE_PI='{"state":"live","status":{"app":"pi","state":"idle"},"turn":0}'
DONE_PI='{"state":"live","status":{"app":"pi","state":"done"},"turn":0}'
WORKING_PI='{"state":"live","status":{"app":"pi","state":"working"},"turn":1}'

space_rec harness "$WORK/proj-harness" tb-boss '["t-boss"]' '{"boss":"Boss"}'
space_rec other "$WORK/proj-other" tb-otherboss '["t-otherboss"]' '{"boss":"Boss","overleg":"Overleg","overleg_tab":"tb-otherleg","overleg_terminals":["t-otherleg"]}'
space_rec bare "$WORK/proj-other" tb-bare '["t-bare"]' '{"boss":"Boss"}'
space_rec handle "$WORK/proj-handle" tb-handle '["t-hboss"]' '{"boss":"Boss","overleg":"Overleg","overleg_tab":"tb-hleg","overleg_terminals":["t-hleg"]}'

# ------------------------------------------------- 1. valid handoff, no workers, idle/done Boss --
for state in IDLE_PI DONE_PI; do
	new_case "valid handoff to an idle/done Werk-Boss with zero workers ($state)"
	reset_case
	printf '%s\n' "${!state}" >"$HC_GET"
	printf '%s\n' "$WORKING_PI" >"$HC_ON_SEND"
	live t-boss tb-boss harness-boss ""
	run_in "$WORK/proj-harness" env PI_CONTEXT_ROLE=overleg "$DELEGATE" boss "please take the spec"
	if [ "$RC" -eq 0 ]; then pass 'the handoff exits 0'; else fail "exit $RC" "$OUT"; fi
	if [ "$(sent_n)" = 1 ]; then pass 'exactly one message'; else fail "expected one send, got $(sent_n)" "$(cat "$HC_SENT")"; fi
	if [ "$(sent_term)" = t-boss ]; then pass 'it goes to the unique Boss terminal'; else fail "it went to '$(sent_term)'"; fi
	if [ "$(sent_text)" = "please take the spec" ]; then pass 'the text is delivered unchanged'; else fail "text was '$(sent_text)'"; fi
	case $OUT in
	*sent*done*|*sent*idle*|*"sent to harness boss (t-boss)"*) pass 'the output names the delivered role/terminal' ;;
	*) fail 'the success line does not name the handoff' "$OUT" ;;
	esac
done

# ------------------------------------------------------------- 2. missing receipt is a failure --
new_case 'hc send exits 0 but the receipt cannot be verified'
reset_case
printf '%s\n' "$IDLE_PI" >"$HC_GET"
live t-boss tb-boss harness-boss ""
run_in "$WORK/proj-harness" env PI_CONTEXT_ROLE=overleg "$DELEGATE" boss "no receipt here"
if [ "$RC" -ne 0 ]; then pass 'missing receipt exits non-zero'; else fail 'missing receipt exited 0' "$OUT"; fi
case $OUT in
*receipt*) pass 'the refusal names the unverified receipt' ;;
*) fail 'the refusal does not mention the receipt' "$OUT" ;;
esac
if [ "$(sent_n)" = 1 ]; then pass 'the send was attempted once'; else fail "expected one attempt, got $(sent_n)" "$(cat "$HC_SENT")"; fi

# ---------------------------------------------------- 3. unreachable Boss: finished tab --
new_case 'a finished Boss tab is unreachable'
reset_case
live t-boss tb-boss harness-boss finished
run_in "$WORK/proj-harness" env PI_CONTEXT_ROLE=overleg "$DELEGATE" boss "anyone home?"
if [ "$RC" -ne 0 ]; then pass 'it exits non-zero'; else fail 'finished Boss was accepted' "$OUT"; fi
case $OUT in
*unreachable*|*finished*|*dead*) pass 'the refusal says the Boss is unreachable' ;;
*) fail 'the refusal does not say unreachable' "$OUT" ;;
esac
if [ "$(sent_n)" = 0 ]; then pass 'nothing is sent'; else fail 'something was sent' "$(cat "$HC_SENT")"; fi

# ---------------------------------------------------------------- 4. ambiguous Boss tabs --
new_case 'two possible Boss tabs are ambiguous'
reset_case
live t-boss tb-boss harness-boss ""
live t-boss2 tb-extra Boss ""
run_in "$WORK/proj-harness" env PI_CONTEXT_ROLE=overleg "$DELEGATE" boss "ambiguous"
if [ "$RC" -ne 0 ]; then pass 'ambiguous Boss exits non-zero'; else fail 'ambiguous Boss was accepted' "$OUT"; fi
case $OUT in
*ambiguous*) pass 'the refusal says ambiguous' ;;
*) fail 'the refusal does not say ambiguous' "$OUT" ;;
esac
if [ "$(sent_n)" = 0 ]; then pass 'nothing is sent'; else fail 'something was sent' "$(cat "$HC_SENT")"; fi

# --------------------------------------------------------- 5. no Boss / wrong space or role --
new_case 'a space with no live Boss tab sends nothing'
reset_case
live t-overleg tb-overleg Overleg ""
run_in "$WORK/proj-harness" env PI_CONTEXT_ROLE=overleg "$DELEGATE" boss "no boss"
if [ "$RC" -ne 0 ]; then pass 'it exits non-zero'; else fail 'no Boss was accepted' "$OUT"; fi
case $OUT in
*wrong\ role*|*no\ live*|*Boss*) pass 'the refusal names the missing/wrong role' ;;
*) fail 'the refusal is unclear' "$OUT" ;;
esac
if [ "$(sent_n)" = 0 ]; then pass 'nothing is sent'; else fail 'something was sent' "$(cat "$HC_SENT")"; fi

new_case 'wrong space or wrong role is refused before sending'
reset_case
live t-boss tb-boss harness-boss ""
live t-otherleg tb-otherleg other-overleg ""
run_in "$WORK/proj-harness" env PI_CONTEXT_ROLE=overleg "$DELEGATE" boss --space nosuch "wrong space"
if [ "$RC" -ne 0 ] && [ "$(sent_n)" = 0 ]; then pass 'an unknown target space is refused with no send'; else fail "unknown space rc=$RC sends=$(sent_n)" "$OUT"; fi
run_in "$WORK/proj-harness" env PI_CONTEXT_ROLE=overleg "$DELEGATE" boss --space other --role boss "wrong role"
if [ "$RC" -ne 0 ] && [ "$(sent_n)" = 0 ]; then pass 'a cross-space Boss handoff is refused with no send'; else fail "cross-space boss rc=$RC sends=$(sent_n)" "$OUT"; fi
run_in "$WORK/proj-harness" env PI_CONTEXT_ROLE=boss "$DELEGATE" boss "boss cannot handoff"
if [ "$RC" -ne 0 ] && [ "$(sent_n)" = 0 ]; then pass 'a Boss caller role is refused with no send'; else fail "boss caller rc=$RC sends=$(sent_n)" "$OUT"; fi
run_in "$WORK/proj-harness" env PI_CONTEXT_ROLE=overleg "$DELEGATE" boss --role overleg "own-space wrong role"
if [ "$RC" -ne 0 ] && [ "$(sent_n)" = 0 ]; then pass 'own-space --role overleg is refused with no send'; else fail "own overleg rc=$RC sends=$(sent_n)" "$OUT"; fi

# ------------------------------------------------------------------ 6. hc missing --
new_case 'hc is not on PATH'
reset_case
live t-boss tb-boss harness-boss ""
# Drop the stub, keep only system dirs where no hc lives (the stub is the only one in this PATH).
OUT=$(cd "$WORK/proj-harness" && env -u PI_SPACE_ROLE -u PI_CONTEXT_ROLE PATH="$WORK/nohc:/usr/local/bin:/usr/bin:/bin" PI_SPACE_ROOT="$PI_SPACE_ROOT" PI_BOSS_ROOT="$PI_BOSS_ROOT" PI_SPACE_RULES_TEMPLATE="$PI_SPACE_RULES_TEMPLATE" "$DELEGATE" boss "no hc here" 2>&1)
RC=$?
if [ "$RC" -ne 0 ]; then pass 'it exits non-zero'; else fail 'missing hc exited 0' "$OUT"; fi
case $OUT in
*hc\ is\ not\ on\ PATH*) pass 'the refusal names hc' ;;
*) fail 'the refusal does not name hc' "$OUT" ;;
esac
if [ "$(sent_n)" = 0 ]; then pass 'nothing is sent'; else fail 'something was sent' "$(cat "$HC_SENT")"; fi

# ------------------------------------------------- 7. explicit cross-space Overleg-to-Overleg --
new_case 'an explicit cross-space Overleg-to-Overleg handoff carries kind/thread/hop'
reset_case
printf '%s\n' "$IDLE_PI" >"$HC_GET"
printf '%s\n' "$WORKING_PI" >"$HC_ON_SEND"
live t-otherleg tb-otherleg other-overleg ""
run_in "$WORK/proj-harness" env PI_CONTEXT_ROLE=overleg "$DELEGATE" boss --space other --role overleg --kind question --thread thr-42 --max-hop 2 "can you take this?"
if [ "$RC" -eq 0 ]; then pass 'the explicit handoff exits 0'; else fail "exit $RC" "$OUT"; fi
if [ "$(sent_n)" = 1 ] && [ "$(sent_term)" = t-otherleg ]; then pass 'it reaches the target space Overleg terminal'; else fail "send='$(cat "$HC_SENT")'"; fi
text=$(sent_text)
case $text in
*"kind=question"*"thread=thr-42"*"max-hop=2"*"can you take this?"*) pass 'the line carries kind, thread, hop and text' ;;
*) fail 'the line is missing metadata or text' "$text" ;;
esac

new_case 'explicit cross-space handoff refuses missing/invalid metadata and non-Overleg targets'
reset_case
live t-otherleg tb-otherleg other-overleg ""
for _args in \
	"--space other --role overleg --thread thr-1 --max-hop 2" \
	"--space other --role overleg --kind question --max-hop 2" \
	"--space other --role overleg --kind question --thread thr-1" \
	"--space other --role overleg --kind question --thread thr-1 --max-hop 0" \
	"--space other --role overleg --kind question --thread thr-1 --max-hop x" \
	"--space other --role overleg --kind question --thread thr-1 --max-hop 9"; do
	# shellcheck disable=SC2086
	run_in "$WORK/proj-harness" env PI_CONTEXT_ROLE=overleg "$DELEGATE" boss $_args "should not go"
	if [ "$RC" -ne 0 ] && [ "$(sent_n)" = 0 ]; then pass "refused with no send: $_args"; else fail "not refused: $_args (rc=$RC sends=$(sent_n))" "$OUT"; fi
done
run_in "$WORK/proj-harness" env PI_CONTEXT_ROLE=boss "$DELEGATE" boss --space other --role overleg --kind question --thread thr-1 --max-hop 2 "wrong caller"
if [ "$RC" -ne 0 ] && [ "$(sent_n)" = 0 ]; then pass 'a non-Overleg caller is refused with no send'; else fail "non-overleg caller rc=$RC sends=$(sent_n)" "$OUT"; fi
run_in "$WORK/proj-harness" env AGENT_SLUG=w1 "$DELEGATE" boss --space other --role overleg --kind question --thread thr-1 --max-hop 2 "worker caller"
if [ "$RC" -ne 0 ] && [ "$(sent_n)" = 0 ]; then pass 'a worker caller is refused with no send'; else fail "worker caller rc=$RC sends=$(sent_n)" "$OUT"; fi
run_in "$WORK/proj-harness" env PI_CONTEXT_ROLE=overleg "$DELEGATE" boss --space bare --role overleg --kind question --thread thr-1 --max-hop 2 "no overleg tab"
if [ "$RC" -ne 0 ] && [ "$(sent_n)" = 0 ]; then pass 'a target space without an Overleg tab is refused with no send'; else fail "bare overleg rc=$RC sends=$(sent_n)" "$OUT"; fi

# ------------------------------------------- 8. explicit role addresses: work-boss/overleg-boss --
new_case 'explicit work-boss addresses the unique live Werk-Boss exactly once'
reset_case
printf '%s\n' "$IDLE_PI" >"$HC_GET"
printf '%s\n' "$WORKING_PI" >"$HC_ON_SEND"
live t-boss tb-boss harness-boss ""
run_in "$WORK/proj-harness" env PI_CONTEXT_ROLE=overleg "$DELEGATE" work-boss "please take the spec"
if [ "$RC" -eq 0 ]; then pass 'work-boss exits 0'; else fail "exit $RC" "$OUT"; fi
if [ "$(sent_n)" = 1 ] && [ "$(sent_term)" = t-boss ] && [ "$(sent_text)" = "please take the spec" ]; then
	pass 'exactly one delivery to the Werk-Boss with the text unchanged'
else
	fail "work-boss send='$(cat "$HC_SENT")'"
fi

new_case 'explicit overleg-boss addresses the Overleg tab exactly once, never a Boss or worker'
reset_case
printf '%s\n' "$IDLE_PI" >"$HC_GET"
printf '%s\n' "$WORKING_PI" >"$HC_ON_SEND"
live t-hleg tb-hleg Overleg ""
live t-hboss tb-hboss Boss ""
live t-hworker tb-hworker worker-1 ""
run_in "$WORK/proj-handle" env PI_CONTEXT_ROLE=overleg "$DELEGATE" overleg-boss "overleg only"
if [ "$RC" -eq 0 ]; then pass 'overleg-boss exits 0'; else fail "exit $RC" "$OUT"; fi
if [ "$(sent_n)" = 1 ] && [ "$(sent_term)" = t-hleg ] && [ "$(sent_text)" = "overleg only" ]; then
	pass 'exactly one delivery to the Overleg tab with the text unchanged'
else
	fail "overleg-boss send='$(cat "$HC_SENT")'"
fi

new_case 'overleg-boss refuses when no live Overleg tab exists, even with a live Boss'
reset_case
live t-hboss tb-hboss Boss ""
run_in "$WORK/proj-handle" env PI_CONTEXT_ROLE=overleg "$DELEGATE" overleg-boss "no overleg"
if [ "$RC" -ne 0 ] && [ "$(sent_n)" = 0 ]; then pass 'refused with no send'; else fail "rc=$RC sends=$(sent_n)" "$OUT"; fi

new_case 'work-boss fails closed at zero live, two live, and wrong space'
reset_case
live t-dead tb-boss harness-boss finished '"exit_code":1'
run_in "$WORK/proj-harness" env PI_CONTEXT_ROLE=overleg "$DELEGATE" work-boss "zero live"
if [ "$RC" -ne 0 ] && [ "$(sent_n)" = 0 ]; then pass 'zero live candidates refuses with no send'; else fail "zero live rc=$RC sends=$(sent_n)" "$OUT"; fi
reset_case
live t-boss tb-boss harness-boss ""
live t-boss2 tb-extra Boss ""
run_in "$WORK/proj-harness" env PI_CONTEXT_ROLE=overleg "$DELEGATE" work-boss "two live"
if [ "$RC" -ne 0 ] && [ "$(sent_n)" = 0 ]; then pass 'two live candidates is ambiguous and sends nothing'; else fail "two live rc=$RC sends=$(sent_n)" "$OUT"; fi
reset_case
live t-boss tb-boss harness-boss ""
live t-otherboss tb-otherboss other-boss ""
run_in "$WORK/proj-harness" env PI_CONTEXT_ROLE=overleg "$DELEGATE" work-boss --space other "wrong space"
if [ "$RC" -ne 0 ] && [ "$(sent_n)" = 0 ]; then pass 'work-boss with a foreign --space refuses with no send'; else fail "wrong space rc=$RC sends=$(sent_n)" "$OUT"; fi
run_in "$WORK/proj-harness" env PI_CONTEXT_ROLE=overleg "$DELEGATE" work-boss --role overleg "wrong role"
if [ "$RC" -ne 0 ] && [ "$(sent_n)" = 0 ]; then pass 'work-boss refuses --role overleg with no send'; else fail "wrong role rc=$RC sends=$(sent_n)" "$OUT"; fi
run_in "$WORK/proj-harness" env AGENT_SLUG=w1 "$DELEGATE" work-boss "worker caller"
if [ "$RC" -ne 0 ] && [ "$(sent_n)" = 0 ]; then pass 'a worker caller is refused with no send'; else fail "worker caller rc=$RC sends=$(sent_n)" "$OUT"; fi
run_in "$WORK/proj-harness" env PI_CONTEXT_ROLE=boss "$DELEGATE" work-boss "boss caller"
if [ "$RC" -ne 0 ] && [ "$(sent_n)" = 0 ]; then pass 'a Boss caller is refused with no send'; else fail "boss caller rc=$RC sends=$(sent_n)" "$OUT"; fi

new_case 'one live Boss plus one finished terminal: only the live terminal gets exactly one delivery'
reset_case
printf '%s\n' "$IDLE_PI" >"$HC_GET"
printf '%s\n' "$WORKING_PI" >"$HC_ON_SEND"
live t-dead tb-boss harness-boss finished '"exit_code":1'
live t-boss tb-boss harness-boss ""
run_in "$WORK/proj-harness" env PI_CONTEXT_ROLE=overleg "$DELEGATE" work-boss "only live"
if [ "$RC" -eq 0 ]; then pass 'the handoff exits 0'; else fail "exit $RC" "$OUT"; fi
if [ "$(sent_n)" = 1 ] && [ "$(sent_term)" = t-boss ] && [ "$(sent_text)" = "only live" ]; then
	pass 'one delivery to the live terminal only'
else
	fail "send='$(cat "$HC_SENT")'"
fi

new_case 'explicit role addresses keep authorization and cross-space overleg metadata'
reset_case
live t-hboss tb-hboss Boss ""
live t-otherleg tb-otherleg other-overleg ""
printf '%s\n' "$IDLE_PI" >"$HC_GET"
printf '%s\n' "$WORKING_PI" >"$HC_ON_SEND"
run_in "$WORK/proj-handle" env PI_CONTEXT_ROLE=overleg "$DELEGATE" overleg-boss --kind question "own space metadata"
if [ "$RC" -ne 0 ] && [ "$(sent_n)" = 0 ]; then pass 'own-space overleg-boss refuses cross-space metadata'; else fail "metadata rc=$RC sends=$(sent_n)" "$OUT"; fi
run_in "$WORK/proj-handle" env AGENT_SLUG=w1 "$DELEGATE" overleg-boss "worker caller"
if [ "$RC" -ne 0 ] && [ "$(sent_n)" = 0 ]; then pass 'overleg-boss refuses a worker caller'; else fail "worker rc=$RC sends=$(sent_n)" "$OUT"; fi
run_in "$WORK/proj-handle" env PI_CONTEXT_ROLE=overleg "$DELEGATE" overleg-boss --space other --role overleg --kind question --thread thr-2 --max-hop 2 "cross-space overleg"
if [ "$RC" -eq 0 ] && [ "$(sent_n)" = 1 ] && [ "$(sent_term)" = t-otherleg ]; then pass 'cross-space overleg-boss reaches the target Overleg tab once'; else fail "cross-space send='$(cat "$HC_SENT")' rc=$RC" "$OUT"; fi
case $(sent_text) in
*"kind=question"*"thread=thr-2"*"max-hop=2"*"cross-space overleg"*) pass 'the handoff keeps kind/thread/hop metadata' ;;
*) fail 'metadata missing from the handoff' "$(sent_text)" ;;
esac

printf '\n%d passed, %d failed\n' "$PASS_N" "$FAIL_N"
[ "$FAIL_N" -eq 0 ]
