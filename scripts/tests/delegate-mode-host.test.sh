#!/usr/bin/env bash
# Tests that the host mode check is explicit and that the warning when a start is not witnessed
# prints the terminal's own last line.
#
# On Linux every supported host can run bare, sandboxed and no-net, and an unknown mode is not an
# answer; `shell_mode_ok` pins that rule. A start nobody witnessed has to print the terminal's own
# last line, because a dead tab must not look like a successful spawn. No network, no herdr, no
# pi: the stubs are the shape scripts/tests/delegate-spawn-reported.test.sh builds.
set -uo pipefail
# Not a worker's suite: `delegate spawn` and `delegate wait --forever` are refused for a worker by
# its own `AGENT_SLUG`, and this suite is the boss's side of both. The environment is this suite's
# to own (see the Makefile's scripts-test note), so the slug is cleared here, beside $HOME and
# $PI_SPACE_ROOT, and a run inside a worker tab tests what a CI run tests.
unset AGENT_SLUG

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DELEGATE=${PI_MODE_DELEGATE:-$ROOT/bin/delegate}
SPACE=${PI_MODE_SPACE:-$ROOT/bin/space}
RESOLVE="$ROOT/bin/shell-resolve.sh"
for f in "$DELEGATE" "$SPACE" "$RESOLVE"; do
	[ -e "$f" ] || {
		printf 'FATAL: %s is missing\n' "$f" >&2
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
export PATH="$WORK/stub:$PI_SPACE_ROOT/bin:$PATH"

# The waits are not what is under test: a stub `sleep` keeps the 40-second start watch and the
# poll loop from costing the suite a minute each.
printf '#!/bin/sh\nexit 0\n' >"$WORK/stub/sleep"

# Every tab.new the delegate opens is appended here, so "no tab was opened" and "which runner the
# restart used" are facts about a file and not about prose.
: >"$WORK/tabs.log"
cat >"$WORK/stub/herdr-app" <<STUB
#!/usr/bin/env bash
case "\$1 \$2" in
"do space.new") printf '{"space":"sp1","tab":"tb1","pane":"p1","terminal":"t1"}\n' ;;
"do tab.new")
	printf '%s\n' "\$*" >>"$WORK/tabs.log"
	printf '{"space":"sp1","tab":"tb2","pane":"p2","terminal":"t2"}\n'
	;;
"do tab.close") printf '{}\n' ;;
"ls "*) printf '{"spaces":[]}\n' ;;
*) printf '{}\n' ;;
esac
STUB
cat >"$WORK/stub/hc" <<STUB
#!/usr/bin/env bash
case "\$1" in
ls) printf '{"terminals":[{"id":"t-boss","state":"idle"}]}\n' ;;
# STUB_HC_READ is the tab's screen: unset means pi came up (the banner the spawn waits for).
read) if [ -n "\${STUB_HC_READ:-}" ]; then printf '%s\n' "\$STUB_HC_READ"; else printf 'escape interrupt\n'; fi ;;
send) exit 0 ;;
*) printf '{}\n' ;;
esac
STUB
printf '#!/usr/bin/env bash\nprintf "[]\\n"\n' >"$WORK/stub/gh"
# jev answers the mode the case is about; the route and the effort stay out of the way.
cat >"$PI_SPACE_ROOT/bin/jev" <<'STUB'
#!/usr/bin/env bash
case "$1" in
plan)
	m=${STUB_JEV_MODE:-bare}
	printf '{"mode":"%s","route":"remote","thinking":"medium","reason":"stub jev","answered":{"mode":"%s","route":"remote","thinking":"medium"}}\n' "$m" "$m"
	;;
*) printf '{}\n' ;;
esac
STUB
printf '#!/usr/bin/env bash\nexit 0\n' >"$PI_SPACE_ROOT/bin/pi-bare"
printf '#!/usr/bin/env bash\nexit 0\n' >"$PI_SPACE_ROOT/bin/pi-sandboxed"
printf '#!/usr/bin/env bash\nexit 0\n' >"$PI_SPACE_ROOT/bin/pi-nonet"
chmod +x "$WORK/stub/"* "$PI_SPACE_ROOT/bin/"*

PASS_N=0
FAIL_N=0
SKIP_N=0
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
skip() { SKIP_N=$((SKIP_N + 1)); printf 'skip %s: %s\n' "$CASE" "$1"; }
run() { OUT=$("$@" 2>&1); RC=$?; }

PRJ="$WORK/proj"
mkdir -p "$PRJ"
printf 'x\n' >"$PRJ/a.txt"
"$SPACE" new --name modes --project "$PRJ" >/dev/null 2>&1
SD="$PI_SPACE_ROOT/state/spaces/modes"
REC="$SD/delegations.json"
mkdir -p "$SD/reports" "$SD/state"
# An explicit empty record (`{}`): a zero-byte existing delegations.json is corrupt worker
# inventory under the fail-closed rule, not "no workers".
printf '{}\n' >"$REC"

# probe_modes — `shell_mode_ok` asked for every mode on this Linux host. One line per mode:
# `<mode> <exit status>`.
probe_modes() {
	bash -c '
		. "$1"
		for m in bare sandboxed no-net nope; do
			shell_mode_ok "$m"
			printf "%s %s\n" "$m" "$?"
		done' _ "$RESOLVE"
}

new_case 'the helper answers every mode on Linux'
EXPECT='bare 0
sandboxed 0
no-net 0
nope 2'
GOT=$(probe_modes)
if [ "$GOT" = "$EXPECT" ]; then
	pass 'on Linux: bare, sandboxed and no-net available, an unknown mode is not an answer'
else
	fail 'the Linux answers are wrong' "$GOT"
fi

new_case 'a start nobody witnessed prints the terminal'"'"'s own last line'
: >"$WORK/tabs.log"
STUB_HC_READ='pi-sandboxed: no sandbox available on this host' \
	run env STUB_HC_READ='pi-sandboxed: no sandbox available on this host' \
	"$DELEGATE" spawn w-dead --paths a.txt --cwd "$PRJ" "write one line in b.txt"
if [ "$RC" -eq 0 ]; then
	pass 'the spawn still exits 0: the tab exists and the wait can still watch it'
else
	fail "the spawn exited $RC; the report has to say why if that changes" "$OUT"
fi
case $OUT in
*"warning: w-dead did not start in terminal t2"*) pass 'the warning names the worker and its terminal' ;;
*) fail 'the warning does not name the terminal' "$OUT" ;;
esac
case $OUT in
*"no sandbox available on this host"*) pass "the terminal's own last line is in the spawn output" ;;
*) fail 'the reason the tab died is not in the output' "$OUT" ;;
esac
printf '{}\n' >"$REC"

printf '\n%s passed, %s failed, %s skipped\n' "$PASS_N" "$FAIL_N" "$SKIP_N"
[ "$FAIL_N" -eq 0 ]
