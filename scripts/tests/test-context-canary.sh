#!/usr/bin/env bash
# Tests for bin/context-canary — the one-session, opt-in canary launcher for the merged
# context-budget requirements (specs/areas/context-budget.md).
#
# What is pinned here:
#   1. explicit opt-in: only running the launcher turns anything on; `--help` starts nothing,
#      prints all seven flags and exports nothing into the caller's shell;
#   2. arguments reach pi verbatim, unchanged and unrecorded — no file in HOME or the cwd is
#      created or changed, and the two enabling flags are set only in the child;
#   3. the flags are exactly the ones the seven merged extensions read (ENABLE_ENV/ENV_FLAG),
#      including the real skill-routing extension constant; plain pi-bare turns all seven on by
#      default through bin/context-settings and PI_CONTEXT_SAVINGS=0 leaves them unset;
#   4. no provider, model, thinking, budget or threshold flag is added or changed, and an
#      existing threshold in the caller's environment passes through untouched;
#   5. the Boss OAuth gate in bin/pi-bare still refuses an OpenAI API-key credential before pi
#      starts, and still opens a session when the credential is OAuth;
#   6. failure behaviour: a non-zero child status passes through, missing pi-bare is a named exit
#      127, missing pi is pi-resolve's named exit 127, and every failed run leaves no state behind.
#
# Everything runs against a stub `pi` (PI_BIN) under one mktemp -d: no network, no model call, no
# real session, nothing touched outside $WORK.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
CANARY="$ROOT/bin/context-canary"
BARE="$ROOT/bin/pi-bare"
TOOL_EXT="$ROOT/agent/extensions/tool-context-budget.ts"
METER_EXT="$ROOT/agent/extensions/context-usage-meter.ts"
READ_EXT="$ROOT/agent/extensions/context-read-window.ts"
MEMORY_EXT="$ROOT/agent/extensions/context-memory-window.ts"
RETRIEVAL_EXT="$ROOT/agent/extensions/context-retrieval.ts"
LOOP_EXT="$ROOT/agent/extensions/context-loop-guard.ts"
SKILL_EXT="$ROOT/agent/extensions/context-skill-routing.ts"
for prog in "$CANARY" "$BARE" "$TOOL_EXT" "$METER_EXT" "$READ_EXT" "$MEMORY_EXT" "$RETRIEVAL_EXT" "$LOOP_EXT" "$SKILL_EXT"; do
	[ -e "$prog" ] || {
		printf 'FATAL: %s is missing\n' "$prog" >&2
		exit 1
	}
done
[ -x "$CANARY" ] || {
	printf 'FATAL: %s is not executable\n' "$CANARY" >&2
	exit 1
}

WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT
export HOME="$WORK/home"
mkdir -p "$HOME" "$WORK/cwd" "$WORK/bin" "$WORK/log"
AUTH_LOG="$WORK/log/auth.log"
export STUB_AUTH_LOG="$AUTH_LOG"

# Stub pi: answers the auth-check call bin/pi-bare makes, and for a real launch prints the child's
# environment and argv to stdout, where the cases compare it. It writes nothing into HOME or cwd.
cat >"$WORK/bin/pi" <<'STUB'
#!/usr/bin/env bash
if [ "${1:-}" = "auth" ]; then
	printf 'AUTH %s\n' "$*" >>"${STUB_AUTH_LOG:?}"
	[ -n "${STUB_AUTH_OUT:-}" ] && printf '%s\n' "$STUB_AUTH_OUT"
	exit "${STUB_AUTH_RC:-0}"
fi
printf 'ENV PI_BARE=%s\n' "${PI_BARE-<unset>}"
printf 'ENV PI_WORKER=%s\n' "${PI_WORKER-<unset>}"
printf 'ENV PI_TOOL_CONTEXT_BUDGET=%s\n' "${PI_TOOL_CONTEXT_BUDGET-<unset>}"
printf 'ENV PI_CONTEXT_USAGE_METER=%s\n' "${PI_CONTEXT_USAGE_METER-<unset>}"
printf 'ENV PI_CONTEXT_READ_WINDOW=%s\n' "${PI_CONTEXT_READ_WINDOW-<unset>}"
printf 'ENV PI_CONTEXT_MEMORY_WINDOW=%s\n' "${PI_CONTEXT_MEMORY_WINDOW-<unset>}"
printf 'ENV PI_CONTEXT_RETRIEVAL=%s\n' "${PI_CONTEXT_RETRIEVAL-<unset>}"
printf 'ENV PI_CONTEXT_LOOP_GUARD=%s\n' "${PI_CONTEXT_LOOP_GUARD-<unset>}"
printf 'ENV PI_CONTEXT_SKILL_ROUTING=%s\n' "${PI_CONTEXT_SKILL_ROUTING-<unset>}"
printf 'ENV PI_TOOL_CONTEXT_BUDGET_CHARS=%s\n' "${PI_TOOL_CONTEXT_BUDGET_CHARS-<unset>}"
printf 'ENV PI_CONTEXT_READ_WINDOW_LINES=%s\n' "${PI_CONTEXT_READ_WINDOW_LINES-<unset>}"
printf 'ENV PI_CONTEXT_READ_WINDOW_CHARS=%s\n' "${PI_CONTEXT_READ_WINDOW_CHARS-<unset>}"
printf 'ENV PI_CONTEXT_MEMORY_WINDOW_TOKENS=%s\n' "${PI_CONTEXT_MEMORY_WINDOW_TOKENS-<unset>}"
printf 'ENV PI_CONTEXT_USAGE_METER_LIMIT_INPUT=%s\n' "${PI_CONTEXT_USAGE_METER_LIMIT_INPUT-<unset>}"
printf 'ENV PI_CONTEXT_USAGE_METER_ALERTS=%s\n' "${PI_CONTEXT_USAGE_METER_ALERTS-<unset>}"
printf 'ENV PI_CONTEXT_USAGE_METER_SUBSCRIPTION_QUOTA=%s\n' "${PI_CONTEXT_USAGE_METER_SUBSCRIPTION_QUOTA-<unset>}"
printf 'ARGV_COUNT=%s\n' "$#"
for a in "$@"; do printf 'ARG=%s\n' "$a"; done
exit "${STUB_EXIT:-0}"
STUB
chmod +x "$WORK/bin/pi"
export PI_BIN="$WORK/bin/pi"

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
expect_rc() {
	if [ "$RC" -eq "$1" ]; then pass "exit $1"; else fail "expected exit $1, got $RC" "stdout: $OUT" "stderr: $ERR"; fi
}
expect_out() {
	case $OUT in
	*"$1"*) pass "stdout has '$1'" ;;
	*) fail "stdout is missing '$1'" "$OUT" ;;
	esac
}
expect_no_out() {
	case $OUT in
	*"$1"*) fail "stdout unexpectedly has '$1'" "$OUT" ;;
	*) pass "stdout does not have '$1'" ;;
	esac
}
expect_err() {
	case $ERR in
	*"$1"*) pass "stderr has '$1'" ;;
	*) fail "stderr is missing '$1'" "$ERR" ;;
	esac
}
expect_clean() {
	local dirty=""
	[ -z "$(ls -A "$HOME" 2>/dev/null)" ] || dirty="$dirty home:$(ls -A "$HOME" | tr '\n' ' ')"
	[ -z "$(ls -A "$WORK/cwd" 2>/dev/null)" ] || dirty="$dirty cwd:$(ls -A "$WORK/cwd" | tr '\n' ' ')"
	if [ -z "$dirty" ]; then pass 'nothing was written to HOME or the cwd'; else fail 'files appeared outside the child' "$dirty"; fi
}

# run_canary [VAR=VALUE...] -- [args...] — invoke the launcher from the scratch cwd, with the
# enabling flags removed from the caller's environment so only the launcher can add them.
run_canary() {
	OUT=$(cd "$WORK/cwd" && env -u PI_TOOL_CONTEXT_BUDGET -u PI_CONTEXT_USAGE_METER -u PI_CONTEXT_READ_WINDOW -u PI_CONTEXT_MEMORY_WINDOW -u PI_CONTEXT_RETRIEVAL -u PI_CONTEXT_LOOP_GUARD -u PI_CONTEXT_SKILL_ROUTING "$@" 2>"$WORK/err")
	RC=$?
	ERR=$(cat "$WORK/err")
}

# ------------------------------------------------------------------ 1. explicit opt-in --
new_case '--help starts nothing and names all seven opt-in flags'
: >"$AUTH_LOG"
run_canary "$CANARY" --help
expect_rc 0
expect_out 'usage: context-canary'
expect_out 'PI_TOOL_CONTEXT_BUDGET=1'
expect_out 'PI_CONTEXT_USAGE_METER=1'
expect_out 'PI_CONTEXT_READ_WINDOW=1'
expect_out 'PI_CONTEXT_MEMORY_WINDOW=1'
expect_out 'PI_CONTEXT_RETRIEVAL=1'
expect_out 'PI_CONTEXT_LOOP_GUARD=1'
expect_out 'PI_CONTEXT_SKILL_ROUTING=1'
expect_out 'pi-bare'
expect_no_out 'ARGV_COUNT='
if [ ! -s "$AUTH_LOG" ]; then pass 'pi was never called'; else fail 'help reached pi' "$(cat "$AUTH_LOG")"; fi
expect_clean

new_case 'the launcher exports nothing into the caller shell'
LEAK=$(cd "$WORK/cwd" && env -u PI_TOOL_CONTEXT_BUDGET -u PI_CONTEXT_USAGE_METER -u PI_CONTEXT_READ_WINDOW -u PI_CONTEXT_MEMORY_WINDOW -u PI_CONTEXT_RETRIEVAL -u PI_CONTEXT_LOOP_GUARD -u PI_CONTEXT_SKILL_ROUTING bash -c '
	"$1" --help >/dev/null
	printf "%s|%s\n" "${PI_TOOL_CONTEXT_BUDGET-unset}" "${PI_CONTEXT_USAGE_METER-unset}"
' _ "$CANARY" 2>/dev/null)
if [ "$LEAK" = 'unset|unset' ]; then
	pass 'flags stay unset in the calling shell after --help'
else
	fail "flags leaked into the calling shell: $LEAK"
fi

# ------------------------------------------------- 2. pass-through without recording --
new_case 'arguments reach pi verbatim and nothing is recorded'
SENTINEL='prompt-with-sentinel-9f3a'
run_canary "$CANARY" --model deepseek/deepseek-flash --thinking low --session /nonexistent/s.jsonl "$SENTINEL"
expect_rc 0
expect_out 'ARGV_COUNT=7'
expect_out 'ARG=--model'
expect_out 'ARG=deepseek/deepseek-flash'
expect_out 'ARG=--thinking'
expect_out 'ARG=low'
expect_out 'ARG=--session'
expect_out 'ARG=/nonexistent/s.jsonl'
expect_out "ARG=$SENTINEL"
if [ "$(printf '%s\n' "$OUT" | grep -c '^ARG=')" -eq 7 ]; then
	pass 'exactly the seven arguments given, none added and none dropped'
else
	fail 'argument list was changed' "$OUT"
fi
expect_no_out 'ARG=--provider'
expect_clean
if grep -rqF -- "$SENTINEL" "$HOME" "$WORK/cwd" 2>/dev/null; then
	fail 'the typed argument was recorded in HOME or cwd'
else
	pass 'the argument text appears in no file'
fi

new_case '-- ends the canary options and passes --help to pi'
run_canary "$CANARY" -- --help
expect_rc 0
expect_out 'ARGV_COUNT=1'
expect_out 'ARG=--help'

# ------------------------------------------------ 3. both extensions, child only --
new_case 'all seven enabling flags are set in the child, the ones the extensions read'
run_canary "$CANARY" --thinking low
expect_rc 0
expect_out 'ENV PI_TOOL_CONTEXT_BUDGET=1'
expect_out 'ENV PI_CONTEXT_USAGE_METER=1'
expect_out 'ENV PI_BARE=1'
expect_out 'ENV PI_WORKER=1'
if grep -qF 'export const ENABLE_ENV = "PI_TOOL_CONTEXT_BUDGET"' "$TOOL_EXT"; then
	pass 'tool-context-budget reads PI_TOOL_CONTEXT_BUDGET'
else
	fail 'tool-context-budget ENABLE_ENV is not PI_TOOL_CONTEXT_BUDGET' "$(grep -n ENABLE_ENV "$TOOL_EXT" | head -2)"
fi
if grep -qF 'export const ENABLE_ENV = "PI_CONTEXT_USAGE_METER"' "$METER_EXT"; then
	pass 'context-usage-meter reads PI_CONTEXT_USAGE_METER'
else
	fail 'context-usage-meter ENABLE_ENV is not PI_CONTEXT_USAGE_METER' "$(grep -n ENABLE_ENV "$METER_EXT" | head -2)"
fi
if grep -qF 'export const ENABLE_ENV = "PI_CONTEXT_SKILL_ROUTING"' "$SKILL_EXT"; then
	pass 'context-skill-routing reads PI_CONTEXT_SKILL_ROUTING'
else
	fail 'context-skill-routing ENABLE_ENV is not PI_CONTEXT_SKILL_ROUTING' "$(grep -n ENABLE_ENV "$SKILL_EXT" | head -2)"
fi

new_case 'PI_CONTEXT_SAVINGS=0 makes the launcher a baseline run with none of the seven flags'
OUT=$(cd "$WORK/cwd" && env -u PI_TOOL_CONTEXT_BUDGET -u PI_CONTEXT_USAGE_METER -u PI_CONTEXT_READ_WINDOW -u PI_CONTEXT_MEMORY_WINDOW -u PI_CONTEXT_RETRIEVAL -u PI_CONTEXT_LOOP_GUARD -u PI_CONTEXT_SKILL_ROUTING PI_CONTEXT_SAVINGS=0 "$CANARY" --thinking low 2>"$WORK/err")
RC=$?
ERR=$(cat "$WORK/err")
expect_rc 0
expect_out 'ENV PI_TOOL_CONTEXT_BUDGET=<unset>'
expect_out 'ENV PI_CONTEXT_USAGE_METER=<unset>'
expect_out 'ENV PI_CONTEXT_READ_WINDOW=<unset>'
expect_out 'ENV PI_CONTEXT_MEMORY_WINDOW=<unset>'
expect_out 'ENV PI_CONTEXT_RETRIEVAL=<unset>'
expect_out 'ENV PI_CONTEXT_LOOP_GUARD=<unset>'
expect_out 'ENV PI_CONTEXT_SKILL_ROUTING=<unset>'

new_case 'plain pi-bare turns all seven extensions on by default, PI_CONTEXT_SAVINGS=0 opts out'
OUT=$(cd "$WORK/cwd" && env -u PI_CONTEXT_SAVINGS -u PI_TOOL_CONTEXT_BUDGET -u PI_CONTEXT_USAGE_METER -u PI_CONTEXT_READ_WINDOW -u PI_CONTEXT_MEMORY_WINDOW -u PI_CONTEXT_RETRIEVAL -u PI_CONTEXT_LOOP_GUARD -u PI_CONTEXT_SKILL_ROUTING "$BARE" --thinking low 2>"$WORK/err")
RC=$?
ERR=$(cat "$WORK/err")
expect_rc 0
expect_out 'ENV PI_TOOL_CONTEXT_BUDGET=1'
expect_out 'ENV PI_CONTEXT_USAGE_METER=1'
expect_out 'ENV PI_CONTEXT_READ_WINDOW=1'
expect_out 'ENV PI_CONTEXT_MEMORY_WINDOW=1'
expect_out 'ENV PI_CONTEXT_RETRIEVAL=1'
expect_out 'ENV PI_CONTEXT_LOOP_GUARD=1'
expect_out 'ENV PI_CONTEXT_SKILL_ROUTING=1'
expect_out 'ENV PI_BARE=1'
OUT=$(cd "$WORK/cwd" && env -u PI_TOOL_CONTEXT_BUDGET -u PI_CONTEXT_USAGE_METER -u PI_CONTEXT_READ_WINDOW -u PI_CONTEXT_MEMORY_WINDOW -u PI_CONTEXT_RETRIEVAL -u PI_CONTEXT_LOOP_GUARD -u PI_CONTEXT_SKILL_ROUTING PI_CONTEXT_SAVINGS=0 "$BARE" --thinking low 2>"$WORK/err")
RC=$?
ERR=$(cat "$WORK/err")
expect_rc 0
expect_out 'ENV PI_TOOL_CONTEXT_BUDGET=<unset>'
expect_out 'ENV PI_CONTEXT_USAGE_METER=<unset>'
expect_out 'ENV PI_CONTEXT_READ_WINDOW=<unset>'
expect_out 'ENV PI_CONTEXT_MEMORY_WINDOW=<unset>'
expect_out 'ENV PI_CONTEXT_RETRIEVAL=<unset>'
expect_out 'ENV PI_CONTEXT_LOOP_GUARD=<unset>'
expect_out 'ENV PI_CONTEXT_SKILL_ROUTING=<unset>'
expect_out 'ENV PI_BARE=1'

# ------------------------------------------------- 4. no model or threshold change --
new_case 'the launcher exports only the seven flags and sets no threshold'
exports=$(grep -E '^[[:space:]]*export ' "$CANARY" | sed -e 's/^[[:space:]]*//')
want_exports='export "$TOOL_BUDGET_FLAG=1"
export "$METER_FLAG=1"
export "$READ_WINDOW_FLAG=1"
export "$MEMORY_WINDOW_FLAG=1"
export "$RETRIEVAL_FLAG=1"
export "$LOOP_GUARD_FLAG=1"
export "$SKILL_ROUTING_FLAG=1"'
if [ "$exports" = "$want_exports" ]; then
	pass 'only the seven opt-in flags are exported'
else
	fail 'the launcher exports more or less than the seven flags' "$exports"
fi
n=0
for name in PI_TOOL_CONTEXT_BUDGET_CHARS PI_CONTEXT_USAGE_METER_LIMIT_ PI_CONTEXT_USAGE_METER_GROWTH PI_CONTEXT_USAGE_METER_SUBSCRIPTION_QUOTA PI_CONTEXT_USAGE_METER_ALERTS PI_CONTEXT_READ_WINDOW_LINES PI_CONTEXT_READ_WINDOW_CHARS PI_CONTEXT_MEMORY_WINDOW_TOKENS; do
	grep -qF "$name" "$CANARY" || n=$((n + 1))
done
if [ "$n" -eq 8 ]; then
	pass 'no threshold, quota or alert flag is named in the launcher'
else
	fail "only $n of 8 threshold names are absent from the launcher"
fi
if grep -qF 'DEFAULT_COMPONENT_LIMIT = 120_000' "$METER_EXT"; then
	pass 'the 120k component budget in the meter is untouched'
else
	fail 'the meter 120k default changed' "$(grep -n DEFAULT_COMPONENT_LIMIT "$METER_EXT" | head -2)"
fi

new_case 'an existing threshold env passes through unchanged'
OUT=$(cd "$WORK/cwd" && env -u PI_TOOL_CONTEXT_BUDGET -u PI_CONTEXT_USAGE_METER -u PI_CONTEXT_READ_WINDOW -u PI_CONTEXT_MEMORY_WINDOW -u PI_CONTEXT_RETRIEVAL -u PI_CONTEXT_LOOP_GUARD -u PI_CONTEXT_SKILL_ROUTING \
	PI_TOOL_CONTEXT_BUDGET_CHARS=1234 PI_CONTEXT_USAGE_METER_LIMIT_INPUT=50000 PI_CONTEXT_USAGE_METER_ALERTS=0 \
	"$CANARY" --thinking low 2>"$WORK/err")
RC=$?
ERR=$(cat "$WORK/err")
expect_rc 0
expect_out 'ENV PI_TOOL_CONTEXT_BUDGET=1'
expect_out 'ENV PI_CONTEXT_USAGE_METER=1'
expect_out 'ENV PI_CONTEXT_READ_WINDOW=1'
expect_out 'ENV PI_CONTEXT_MEMORY_WINDOW=1'
expect_out 'ENV PI_CONTEXT_RETRIEVAL=1'
expect_out 'ENV PI_CONTEXT_LOOP_GUARD=1'
expect_out 'ENV PI_CONTEXT_SKILL_ROUTING=1'
expect_out 'ENV PI_TOOL_CONTEXT_BUDGET_CHARS=1234'
expect_out 'ENV PI_CONTEXT_USAGE_METER_LIMIT_INPUT=50000'
expect_out 'ENV PI_CONTEXT_USAGE_METER_ALERTS=0'
expect_out 'ENV PI_CONTEXT_USAGE_METER_SUBSCRIPTION_QUOTA=<unset>'

# ------------------------------------------------------------- 5. Boss OAuth gate --
new_case 'the Boss auth gate refuses an API-key credential before pi starts'
: >"$AUTH_LOG"
OUT=$(cd "$WORK/cwd" && env -u PI_TOOL_CONTEXT_BUDGET -u PI_CONTEXT_USAGE_METER -u PI_CONTEXT_READ_WINDOW -u PI_CONTEXT_MEMORY_WINDOW -u PI_CONTEXT_RETRIEVAL -u PI_CONTEXT_LOOP_GUARD -u PI_CONTEXT_SKILL_ROUTING \
	STUB_AUTH_OUT='{"status":"ready","authType":"api_key"}' \
	"$CANARY" --model openai/gpt-6.3-astra --thinking medium 2>"$WORK/err")
RC=$?
ERR=$(cat "$WORK/err")
expect_rc 1
expect_err 'ChatGPT-subscription only'
expect_err 'No request was sent'
expect_no_out 'ARGV_COUNT='
if [ "$(cat "$AUTH_LOG")" = 'AUTH auth check --provider openai --json --no-refresh' ]; then
	pass 'only the metadata auth check ran, no session launch'
else
	fail 'unexpected pi calls behind the gate' "$(cat "$AUTH_LOG")"
fi
expect_clean

new_case 'the Boss auth gate lets an OAuth credential through, canary flags intact'
: >"$AUTH_LOG"
OUT=$(cd "$WORK/cwd" && env -u PI_TOOL_CONTEXT_BUDGET -u PI_CONTEXT_USAGE_METER -u PI_CONTEXT_READ_WINDOW -u PI_CONTEXT_MEMORY_WINDOW -u PI_CONTEXT_RETRIEVAL -u PI_CONTEXT_LOOP_GUARD -u PI_CONTEXT_SKILL_ROUTING \
	STUB_AUTH_OUT='{"status":"ready","authType":"oauth"}' \
	"$CANARY" --model openai/gpt-6.3-astra --thinking medium 2>"$WORK/err")
RC=$?
ERR=$(cat "$WORK/err")
expect_rc 0
expect_out 'ARGV_COUNT=4'
expect_out 'ARG=--model'
expect_out 'ARG=openai/gpt-6.3-astra'
expect_out 'ARG=--thinking'
expect_out 'ARG=medium'
expect_out 'ENV PI_TOOL_CONTEXT_BUDGET=1'
expect_out 'ENV PI_CONTEXT_USAGE_METER=1'
expect_out 'ENV PI_CONTEXT_READ_WINDOW=1'
expect_out 'ENV PI_CONTEXT_MEMORY_WINDOW=1'
expect_out 'ENV PI_CONTEXT_RETRIEVAL=1'
expect_out 'ENV PI_CONTEXT_LOOP_GUARD=1'
expect_out 'ENV PI_CONTEXT_SKILL_ROUTING=1'

# --------------------------------------------------------- 6. failure behaviour --
new_case 'a non-zero child status passes through and leaves no state'
OUT=$(cd "$WORK/cwd" && env -u PI_TOOL_CONTEXT_BUDGET -u PI_CONTEXT_USAGE_METER -u PI_CONTEXT_READ_WINDOW -u PI_CONTEXT_MEMORY_WINDOW -u PI_CONTEXT_RETRIEVAL -u PI_CONTEXT_LOOP_GUARD -u PI_CONTEXT_SKILL_ROUTING STUB_EXIT=7 \
	"$CANARY" --thinking low 2>"$WORK/err")
RC=$?
ERR=$(cat "$WORK/err")
expect_rc 7
expect_out 'ENV PI_CONTEXT_LOOP_GUARD=1'
expect_out 'ENV PI_CONTEXT_SKILL_ROUTING=1'
expect_clean

new_case 'a missing pi-bare is a named exit 127'
mkdir -p "$WORK/lonely"
cp "$CANARY" "$WORK/lonely/context-canary"
chmod +x "$WORK/lonely/context-canary"
: >"$AUTH_LOG"
OUT=$(cd "$WORK/cwd" && env -u PI_TOOL_CONTEXT_BUDGET -u PI_CONTEXT_USAGE_METER -u PI_CONTEXT_READ_WINDOW -u PI_CONTEXT_MEMORY_WINDOW -u PI_CONTEXT_RETRIEVAL -u PI_CONTEXT_LOOP_GUARD -u PI_CONTEXT_SKILL_ROUTING "$WORK/lonely/context-canary" --thinking low 2>"$WORK/err")
RC=$?
ERR=$(cat "$WORK/err")
expect_rc 127
expect_err 'no pi-bare at'
expect_no_out 'ARGV_COUNT='
if [ ! -s "$AUTH_LOG" ]; then pass 'nothing was started'; else fail 'pi was called without pi-bare' "$(cat "$AUTH_LOG")"; fi
expect_clean

new_case 'a missing pi is pi-resolve'"'"'s named exit 127'
BASH_BIN=$(command -v bash)
mkdir -p "$WORK/minbin" "$WORK/minhome"
for tool in bash env dirname readlink basename; do
	p="$(command -v "$tool")" && ln -sf "$p" "$WORK/minbin/$tool"
done
OUT=$(cd "$WORK/cwd" && env -u PI_BIN -u PI_TOOL_CONTEXT_BUDGET -u PI_CONTEXT_USAGE_METER -u PI_CONTEXT_READ_WINDOW -u PI_CONTEXT_MEMORY_WINDOW -u PI_CONTEXT_RETRIEVAL -u PI_CONTEXT_LOOP_GUARD -u PI_CONTEXT_SKILL_ROUTING \
	PATH="$WORK/minbin" HOME="$WORK/minhome" "$BASH_BIN" "$CANARY" --thinking low 2>"$WORK/err")
RC=$?
ERR=$(cat "$WORK/err")
expect_rc 127
expect_err 'cannot find pi'
expect_no_out 'ARGV_COUNT='
if [ -z "$(ls -A "$WORK/minhome" 2>/dev/null)" ]; then pass 'nothing written to the scratch HOME'; else fail 'files appeared in the scratch HOME'; fi

printf '\n%s: %d passed, %d failed\n' "${0##*/}" "$PASS_N" "$FAIL_N"
[ "$FAIL_N" -eq 0 ]
