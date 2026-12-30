#!/usr/bin/env bash
# Tests for bin/context-settings and the one central default it feeds into bin/pi-bare (and
# bin/delegate): all seven context savings on by default, PI_CONTEXT_SAVINGS=0 as the explicit
# opt-out, Overleg at 16k max context while Werk-Boss stays at 120k and a worker defaults to
# 180k, and global and
# per-space overrides without a code change. Synthetic records only, under one mktemp -d.
set -uo pipefail
# Hermetic: the suite runs the real launchers under a shell that may already carry the defaults
# (a worker session has them), so every context variable is cleared before any case starts.
unset PI_TOOL_CONTEXT_BUDGET PI_CONTEXT_USAGE_METER PI_CONTEXT_READ_WINDOW PI_CONTEXT_MEMORY_WINDOW \
	PI_CONTEXT_RETRIEVAL PI_CONTEXT_LOOP_GUARD PI_CONTEXT_SKILL_ROUTING PI_CONTEXT_MAX_TOKENS \
	PI_CONTEXT_SAVINGS PI_CONTEXT_ROLE PI_CONTEXT_RETENTION AGENT_SLUG PI_WORKER \
	PI_WORKER_PORT PI_WORKER_PORTS

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SETTINGS="$ROOT/bin/context-settings"
BARE="$ROOT/bin/pi-bare"
DELEGATE="$ROOT/bin/delegate"
for prog in "$SETTINGS" "$BARE" "$DELEGATE"; do
	[ -e "$prog" ] || {
		printf 'FATAL: %s is missing\n' "$prog" >&2
		exit 1
	}
done
[ -x "$SETTINGS" ] || {
	printf 'FATAL: %s is not executable\n' "$SETTINGS" >&2
	exit 1
}

WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT
export HOME="$WORK/home"
mkdir -p "$HOME" "$WORK/root/state/spaces/demo" "$WORK/root/state/spaces/other" "$WORK/proj" "$WORK/other" "$WORK/bin"
export PI_SPACE_ROOT="$WORK/root"
# Two synthetic space records: demo owns $WORK/proj and other owns $WORK/other.
printf '{"name":"demo","project":"%s"}\n' "$WORK/proj" >"$WORK/root/state/spaces/demo/space.json"
printf '{"name":"other","project":"%s"}\n' "$WORK/other" >"$WORK/root/state/spaces/other/space.json"

cat >"$WORK/bin/pi" <<'STUB'
#!/usr/bin/env bash
if [ "${1:-}" = "auth" ]; then printf 'AUTH %s\n' "$*" >>"${STUB_AUTH_LOG:?}"; exit 0; fi
for v in PI_BARE PI_WORKER PI_TOOL_CONTEXT_BUDGET PI_CONTEXT_USAGE_METER PI_CONTEXT_READ_WINDOW \
	PI_CONTEXT_MEMORY_WINDOW PI_CONTEXT_RETRIEVAL PI_CONTEXT_LOOP_GUARD PI_CONTEXT_SKILL_ROUTING \
	PI_CONTEXT_MAX_TOKENS PI_CONTEXT_ROLE; do
	printf 'ENV %s=%s\n' "$v" "$(eval "printf '%s' \"\${$v-<unset>}\"")"
done
exit "${STUB_EXIT:-0}"
STUB
chmod +x "$WORK/bin/pi"
export PI_BIN="$WORK/bin/pi"
export STUB_AUTH_LOG="$WORK/auth.log"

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
run() {
	OUT=$("$SETTINGS" "$@" 2>"$WORK/err")
	RC=$?
	ERR=$(cat "$WORK/err")
}
expect_rc() {
	if [ "$RC" -eq "$1" ]; then pass "exit $1"; else fail "expected exit $1, got $RC" "stdout: $OUT" "stderr: $ERR"; fi
}
expect_out() {
	case $OUT in
	*"$1"*) pass "stdout has '$1'" ;;
	*) fail "stdout is missing '$1'" "$OUT" ;;
	esac
}
expect_err() {
	case $ERR in
	*"$1"*) pass "stderr has '$1'" ;;
	*) fail "stderr is missing '$1'" "$ERR" ;;
	esac
}
expect_env() {
	case $OUT in
	*"$1"*) pass "env has '$1'" ;;
	*) fail "env is missing '$1'" "$OUT" ;;
	esac
}
expect_no_env() {
	case $OUT in
	*"$1"*) fail "env unexpectedly has '$1'" "$OUT" ;;
	*) pass "env does not have '$1'" ;;
	esac
}
run_bare() {
	OUT=$(cd "${RUN_CWD:-$WORK/proj}" && env "$@" "$BARE" --thinking low 2>"$WORK/err")
	RC=$?
	ERR=$(cat "$WORK/err")
}

# ------------------------------------------------------------------ defaults --
new_case 'defaults: all seven savings on, boss 120k, worker 180k, Overleg 16k'
run show
expect_rc 0
expect_out 'savings=1 (default)'
expect_out 'max_context_tokens=120000 (default)'
expect_out 'overleg_max_context_tokens=16000 (default)'
run get max_context_tokens
expect_out '120000'
run get overleg_max_context_tokens
expect_out '16000'
run env --space demo --role boss
expect_rc 0
for v in PI_TOOL_CONTEXT_BUDGET PI_CONTEXT_USAGE_METER PI_CONTEXT_READ_WINDOW PI_CONTEXT_MEMORY_WINDOW PI_CONTEXT_RETRIEVAL PI_CONTEXT_LOOP_GUARD PI_CONTEXT_SKILL_ROUTING; do
	expect_env "export $v=1"
done
expect_env 'export PI_CONTEXT_MAX_TOKENS=120000'
run env --space demo --role worker
expect_env 'export PI_CONTEXT_MAX_TOKENS=180000'
run env --space demo --role overleg
expect_env 'export PI_CONTEXT_MAX_TOKENS=16000'
run show --json
expect_rc 0
expect_out '"savings": 1'
expect_out '"overleg_max_context_tokens": 16000'

# ------------------------------------------------------------------ opt-out --
new_case 'PI_CONTEXT_SAVINGS=0 opts out completely; explicit PI_CONTEXT_MAX_TOKENS wins per run'
OUT=$(PI_CONTEXT_SAVINGS=0 "$SETTINGS" env --space demo --role overleg 2>"$WORK/err")
RC=$?
ERR=$(cat "$WORK/err")
expect_rc 0
if [ -z "$OUT" ]; then pass 'env prints nothing under PI_CONTEXT_SAVINGS=0'; else fail 'env printed lines under opt-out' "$OUT"; fi
OUT=$(PI_CONTEXT_MAX_TOKENS=55555 "$SETTINGS" env --space demo --role boss 2>"$WORK/err")
RC=$?
ERR=$(cat "$WORK/err")
expect_no_env 'PI_CONTEXT_MAX_TOKENS'
expect_env 'export PI_CONTEXT_LOOP_GUARD=1'

# ------------------------------------------------------------ already set --
new_case 'an already-set flag or max context is kept, the other defaults still apply'
OUT=$(PI_TOOL_CONTEXT_BUDGET=0 PI_CONTEXT_MAX_TOKENS=3333 "$SETTINGS" env --space demo --role boss 2>"$WORK/err")
RC=$?
ERR=$(cat "$WORK/err")
expect_rc 0
expect_no_env 'PI_TOOL_CONTEXT_BUDGET'
expect_no_env 'PI_CONTEXT_MAX_TOKENS'
expect_env 'export PI_CONTEXT_LOOP_GUARD=1'
expect_env 'export PI_CONTEXT_USAGE_METER=1'
OUT=$(cd "$WORK/proj" && env PI_TOOL_CONTEXT_BUDGET=0 PI_CONTEXT_MAX_TOKENS=3333 "$BARE" --thinking low 2>"$WORK/err")
RC=$?
ERR=$(cat "$WORK/err")
expect_rc 0
expect_env 'ENV PI_TOOL_CONTEXT_BUDGET=0'
expect_env 'ENV PI_CONTEXT_LOOP_GUARD=1'
expect_env 'ENV PI_CONTEXT_MAX_TOKENS=3333'

# ------------------------------------------------------------ stale snapshot --
new_case 'a stale PI_CONTEXT_MAX_TOKENS snapshot never changes what the settings files say'
OUT=$(PI_CONTEXT_MAX_TOKENS=40000 "$SETTINGS" get overleg_max_context_tokens --space demo 2>"$WORK/err")
RC=$?
ERR=$(cat "$WORK/err")
expect_rc 0
expect_out '16000'
OUT=$(PI_CONTEXT_MAX_TOKENS=40000 "$SETTINGS" show --space demo 2>"$WORK/err")
RC=$?
ERR=$(cat "$WORK/err")
expect_rc 0
expect_out 'overleg_max_context_tokens=16000 (default)'
# The launch path still keeps an explicit env value (documented); the guard reads the files.
OUT=$(PI_CONTEXT_MAX_TOKENS=40000 "$SETTINGS" env --space demo --role overleg 2>"$WORK/err")
RC=$?
ERR=$(cat "$WORK/err")
expect_rc 0
expect_no_env 'PI_CONTEXT_MAX_TOKENS'

# ------------------------------------------------------------- global set --
new_case 'global setting changes boss/workers without touching Overleg'
run set max_context_tokens 90000
expect_rc 0
expect_out 'max_context_tokens=90000'
run show
expect_out 'max_context_tokens=90000 (global)'
run env --space demo --role boss
expect_env 'export PI_CONTEXT_MAX_TOKENS=90000'
run env --space demo --role overleg
expect_env 'export PI_CONTEXT_MAX_TOKENS=16000'
run set overleg_max_context_tokens 50000
expect_rc 0
run env --space other --role overleg
expect_env 'export PI_CONTEXT_MAX_TOKENS=50000'
run unset overleg_max_context_tokens
expect_rc 0
run env --space other --role overleg
expect_env 'export PI_CONTEXT_MAX_TOKENS=16000'

# ------------------------------------------------------------ per-space set --
new_case 'per-space setting wins over global and leaves other spaces alone'
run set overleg_max_context_tokens 50000
expect_rc 0
run set overleg_max_context_tokens 32000 --space demo
expect_rc 0
expect_out 'overleg_max_context_tokens=32000 in space demo'
run show --space demo
expect_out 'overleg_max_context_tokens=32000 (space)'
expect_out 'max_context_tokens=90000 (global)'
run show --space other
expect_out 'overleg_max_context_tokens=50000 (global)'
run env --space demo --role overleg
expect_env 'export PI_CONTEXT_MAX_TOKENS=32000'
run unset overleg_max_context_tokens --space demo
expect_rc 0
run env --space demo --role overleg
expect_env 'export PI_CONTEXT_MAX_TOKENS=50000'
run env --space other --role overleg
expect_env 'export PI_CONTEXT_MAX_TOKENS=50000'
run unset overleg_max_context_tokens
expect_rc 0
run env --space demo --role overleg
expect_env 'export PI_CONTEXT_MAX_TOKENS=16000'
run set max_context_tokens 64000 --space demo
expect_rc 0
run env --space demo --role boss
expect_env 'export PI_CONTEXT_MAX_TOKENS=64000'
run env --space other --role boss
expect_env 'export PI_CONTEXT_MAX_TOKENS=90000'
run unset max_context_tokens --space demo
expect_rc 0
run env --space demo --role boss
expect_env 'export PI_CONTEXT_MAX_TOKENS=90000'
run set savings 0 --space demo
expect_rc 0
run env --space demo --role boss
expect_rc 0
expect_no_env 'export PI_CONTEXT_LOOP_GUARD=1'
expect_env 'export PI_CONTEXT_MAX_TOKENS=90000'
run env --space other --role boss
expect_env 'export PI_CONTEXT_LOOP_GUARD=1'
run unset savings --space demo
expect_rc 0

# ---------------------------------------------------------------- validation --
new_case 'bad input refuses, writes nothing and names the reason'
before=$(find "$PI_SPACE_ROOT" -type f -printf '%p %s\n' | sort)
run set overleg_max_context_tokens nope --space demo
expect_rc 2
expect_err 'positive integer'
run set max_context_tokens 0
expect_rc 2
expect_err 'positive integer'
run set unknown_key 5
expect_rc 2
expect_err 'unknown key'
run set max_context_tokens 50000 --space nosuch
expect_rc 2
expect_err 'unknown space'
run get bogus
expect_rc 2
expect_err 'unknown key'
after=$(find "$PI_SPACE_ROOT" -type f ! -name '.context-settings.tmp.*' -printf '%p %s\n' | sort)
if [ "$before" = "$after" ]; then pass 'no file changed on a refused command'; else fail 'a refused command still wrote' "$before" "$after"; fi
run unset max_context_tokens --space other
expect_rc 1
expect_err 'no setting file'

# ----------------------------------------------------- central launch default --
new_case 'bin/pi-bare applies the defaults by space and role, with opt-out and override'
new_globals=$WORK/root/state/context-settings.json
printf '{"max_context_tokens": 111000, "overleg_max_context_tokens": 42000}\n' >"$new_globals"
run_bare
expect_rc 0
for v in PI_TOOL_CONTEXT_BUDGET PI_CONTEXT_USAGE_METER PI_CONTEXT_READ_WINDOW PI_CONTEXT_MEMORY_WINDOW PI_CONTEXT_RETRIEVAL PI_CONTEXT_LOOP_GUARD PI_CONTEXT_SKILL_ROUTING; do
	expect_env "ENV $v=1"
done
expect_env 'ENV PI_CONTEXT_MAX_TOKENS=111000'
expect_env 'ENV PI_CONTEXT_ROLE=boss'
# Overleg is recognised by its own saved session file and gets the Overleg threshold.
OUT=$(cd "$WORK/proj" && "$BARE" --thinking low --session "$WORK/overleg.jsonl" 2>"$WORK/err")
RC=$?
ERR=$(cat "$WORK/err")
expect_rc 0
expect_env 'ENV PI_CONTEXT_MAX_TOKENS=42000'
expect_env 'ENV PI_CONTEXT_ROLE=overleg'
# Per-space value overrides global through cwd resolution.
run set max_context_tokens 55000 --space demo
run_bare
expect_env 'ENV PI_CONTEXT_MAX_TOKENS=55000'
# PI_CONTEXT_SAVINGS=0 leaves every saving and the max threshold unset.
run_bare PI_CONTEXT_SAVINGS=0
expect_rc 0
for v in PI_TOOL_CONTEXT_BUDGET PI_CONTEXT_USAGE_METER PI_CONTEXT_READ_WINDOW PI_CONTEXT_MEMORY_WINDOW PI_CONTEXT_RETRIEVAL PI_CONTEXT_LOOP_GUARD PI_CONTEXT_SKILL_ROUTING PI_CONTEXT_MAX_TOKENS; do
	expect_env "ENV $v=<unset>"
done
expect_env 'ENV PI_BARE=1'
# An explicit max context from a comparison run passes through untouched.
run_bare PI_CONTEXT_MAX_TOKENS=7777
expect_env 'ENV PI_CONTEXT_MAX_TOKENS=7777'
expect_env 'ENV PI_CONTEXT_LOOP_GUARD=1'

# ------------------------------------------------------------ delegate launch --
new_case 'bin/delegate worker launches carry the same central exports'
if grep -qF 'worker_context_exports' "$DELEGATE" && grep -qF 'context-settings' "$DELEGATE"; then
	pass 'delegate builds worker exports from bin/context-settings'
else
	fail 'delegate does not wire the central context exports'
fi
if bash -n "$DELEGATE"; then pass 'delegate parses'; else fail 'delegate has a syntax error'; fi

printf '\n%s: %d passed, %d failed\n' "${0##*/}" "$PASS_N" "$FAIL_N"
[ "$FAIL_N" -eq 0 ]
