#!/usr/bin/env bash
# Regression tests for the three review findings on PR #472 (Radar Vol. 35 blip 29):
#   1. role resolution in bin/pi-bare is explicit-role-first: an explicit PI_CONTEXT_ROLE or
#      PI_SPACE_ROLE (boss/overleg) is never overwritten by inherited worker markers, those
#      markers and PI_WORKER are cleared for Boss/Overleg, a real worker marker keeps worker,
#      and the no-marker case is the documented, explicitly exported Boss default (no silent
#      grant, an unknown explicit role fails closed to worker);
#   2. no PI_CONTEXT_RETENTION leak outside the harness: bin/context-settings computes and emits
#      the value per space instead of trusting an inherited PI_CONTEXT_RETENTION, so only a
#      harness space with retention=0 gets 0 and every other space or setting clears an
#      inherited value;
#   3. the silent config fallback is gone: a missing or failing `context-settings env` warns on
#      stderr and fails closed (exit 1) without starting pi; PI_CONTEXT_SAVINGS=0 stays the one
#      explicit opt-out.
# Everything runs against a stub pi and synthetic space records under one mktemp -d: no network,
# no model call, nothing touched outside $WORK.
set -uo pipefail
unset AGENT_SLUG PI_WORKER PI_WORKER_PORT PI_WORKER_PORTS PI_SELF_LEARN PI_SELF_LEARN_SLUG \
	PI_DELEGATE_SLUG PI_BARE PI_SPACE_SLUG PI_SPACE_ROLE PI_CONTEXT_ROLE PI_CONTEXT_RETENTION \
	PI_CONTEXT_SAVINGS PI_CONTEXT_MAX_TOKENS PI_TOOL_CONTEXT_BUDGET PI_CONTEXT_USAGE_METER \
	PI_CONTEXT_READ_WINDOW PI_CONTEXT_MEMORY_WINDOW PI_CONTEXT_RETRIEVAL PI_CONTEXT_LOOP_GUARD \
	PI_CONTEXT_SKILL_ROUTING

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SETTINGS="$ROOT/bin/context-settings"
BARE="$ROOT/bin/pi-bare"
for prog in "$SETTINGS" "$BARE"; do
	[ -x "$prog" ] || {
		printf 'FATAL: %s is missing or not executable\n' "$prog" >&2
		exit 1
	}
done

WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT
export HOME="$WORK/home"
export PI_SPACE_ROOT="$WORK/root"
mkdir -p "$HOME" "$WORK/harness" "$WORK/other" "$WORK/bin" "$WORK/sessions" \
	"$WORK/root/state/spaces/harness" "$WORK/root/state/spaces/other"
printf '{"name":"harness","kind":"harness","project":"%s"}\n' "$WORK/harness" >"$WORK/root/state/spaces/harness/space.json"
printf '{"name":"other","kind":"project","project":"%s"}\n' "$WORK/other" >"$WORK/root/state/spaces/other/space.json"

cat >"$WORK/bin/pi" <<'STUB'
#!/usr/bin/env bash
if [ "${1:-}" = "auth" ]; then exit 0; fi
printf 'START %s\n' "$*" >>"${PI_STUB_LOG:?}"
for v in PI_BARE PI_WORKER PI_CONTEXT_ROLE PI_SPACE_ROLE PI_CONTEXT_RETENTION PI_TOOL_CONTEXT_BUDGET \
	PI_CONTEXT_MAX_TOKENS AGENT_SLUG PI_WORKER_PORT PI_WORKER_PORTS PI_SELF_LEARN \
	PI_SELF_LEARN_SLUG PI_DELEGATE_SLUG; do
	printf 'ENV %s=%s\n' "$v" "$(eval "printf '%s' \"\${$v-<unset>}\"")"
done
STUB
chmod +x "$WORK/bin/pi"
export PI_BIN="$WORK/bin/pi"
export PI_STUB_LOG="$WORK/pi-start.log"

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
run_settings() {
	OUT=$("$SETTINGS" "$@" 2>"$WORK/err")
	RC=$?
	ERR=$(cat "$WORK/err")
}
run_settings_env() { # run_settings_env <VAR=VALUE>... -- <context-settings args...>
	local envs=()
	while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do
		envs+=("$1")
		shift
	done
	[ "$#" -eq 0 ] || shift
	OUT=$(env "${envs[@]+"${envs[@]}"}" "$SETTINGS" "$@" 2>"$WORK/err")
	RC=$?
	ERR=$(cat "$WORK/err")
}
run_bare() { # run_bare <cwd> [VAR=VALUE ...] [--] [args...]
	local cwd=$1 envs=() argv=()
	shift
	while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do
		case $1 in *=*) envs+=("$1") ;; *) argv+=("$1") ;; esac
		shift
	done
	[ "$#" -eq 0 ] || shift
	argv+=("$@")
	: >"$PI_STUB_LOG"
	OUT=$(cd "$cwd" && env "${envs[@]+"${envs[@]}"}" "$BARE" "${argv[@]}" 2>"$WORK/err")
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
expect_started() {
	if [ -s "$PI_STUB_LOG" ]; then pass 'pi was started'; else fail 'pi was not started'; fi
}
expect_not_started() {
	if [ -s "$PI_STUB_LOG" ]; then fail 'pi was started anyway' "$(cat "$PI_STUB_LOG")"; else pass 'pi was not started'; fi
}

# Global harness switch on for the whole suite: retention=0 in the harness space only (the state
# the local rescue puts on this machine). The other space stays on the default (retention=1).
run_settings set retention 0 --space harness
expect_rc 0

# ---------------------------------------------- 1. explicit role wins over inherited markers --
new_case 'explicit PI_CONTEXT_ROLE=boss is not overwritten by inherited worker markers'
run_bare "$WORK/harness" PI_CONTEXT_ROLE=boss PI_WORKER=1 AGENT_SLUG=wrk0 PI_WORKER_PORT=3410 \
	PI_WORKER_PORTS=3419 PI_SELF_LEARN=1 PI_SELF_LEARN_SLUG=learn0 PI_DELEGATE_SLUG=dlg0 -- \
	--thinking low --session "$WORK/sessions/boss.jsonl"
expect_rc 0
expect_started
expect_out 'ENV PI_BARE=1'
expect_out 'ENV PI_WORKER=<unset>'
expect_out 'ENV PI_CONTEXT_ROLE=boss'
expect_out 'ENV PI_SPACE_ROLE=boss'
for m in AGENT_SLUG PI_WORKER_PORT PI_WORKER_PORTS PI_SELF_LEARN PI_SELF_LEARN_SLUG PI_DELEGATE_SLUG; do
	expect_out "ENV $m=<unset>"
done
expect_out 'ENV PI_CONTEXT_RETENTION=0'
expect_out 'ENV PI_TOOL_CONTEXT_BUDGET=1'
expect_out 'ENV PI_CONTEXT_MAX_TOKENS=120000'

new_case 'explicit PI_SPACE_ROLE=overleg is not overwritten by inherited worker markers'
run_bare "$WORK/harness" PI_SPACE_ROLE=overleg PI_WORKER=1 AGENT_SLUG=wrk1 PI_WORKER_PORT=3410 \
	PI_WORKER_PORTS=3419 --thinking low --session "$WORK/sessions/boss.jsonl"
expect_rc 0
expect_started
expect_out 'ENV PI_WORKER=<unset>'
expect_out 'ENV PI_CONTEXT_ROLE=overleg'
expect_out 'ENV PI_SPACE_ROLE=overleg'
expect_out 'ENV AGENT_SLUG=<unset>'
expect_out 'ENV PI_WORKER_PORT=<unset>'
expect_out 'ENV PI_WORKER_PORTS=<unset>'
expect_out 'ENV PI_CONTEXT_RETENTION=0'
expect_out 'ENV PI_CONTEXT_MAX_TOKENS=16000'

new_case 'an explicit role is case-insensitive and an explicit worker stays worker'
run_bare "$WORK/harness" PI_SPACE_ROLE=OVERLEG AGENT_SLUG=wrk2 --thinking low
expect_rc 0
expect_out 'ENV PI_CONTEXT_ROLE=overleg'
expect_out 'ENV PI_WORKER=<unset>'
run_bare "$WORK/harness" PI_CONTEXT_ROLE=worker --thinking low
expect_rc 0
expect_out 'ENV PI_WORKER=1'
expect_out 'ENV PI_CONTEXT_ROLE=worker'
expect_out 'ENV PI_SPACE_ROLE=worker'

new_case 'an unknown explicit role fails closed to worker with a warning'
run_bare "$WORK/harness" PI_CONTEXT_ROLE=ops --thinking low
expect_rc 0
expect_started
expect_out 'ENV PI_WORKER=1'
expect_out 'ENV PI_CONTEXT_ROLE=worker'
expect_out 'ENV PI_SPACE_ROLE=worker'
expect_err 'unknown role ops'
expect_err 'treating this session as worker'

# ---------------------------------------- 2. a real worker marker keeps the worker identity ---
new_case 'without an explicit role a worker marker keeps the session a worker'
for marker in AGENT_SLUG=wrk3 PI_WORKER_PORT=3410 PI_WORKER_PORTS=3419 \
	PI_SELF_LEARN=1 PI_SELF_LEARN_SLUG=learn3 PI_DELEGATE_SLUG=dlg3 PI_WORKER=1; do
	run_bare "$WORK/harness" "$marker" --thinking low --session "$WORK/sessions/boss.jsonl"
	expect_rc 0
	expect_out 'ENV PI_WORKER=1'
	expect_out 'ENV PI_CONTEXT_ROLE=worker'
	expect_out 'ENV PI_SPACE_ROLE=worker'
done
# A non-"1" PI_SELF_LEARN is not a marker (not-boss-marker.ts reads the flag the same way).
run_bare "$WORK/harness" PI_SELF_LEARN=0 --thinking low
expect_rc 0
expect_out 'ENV PI_WORKER=<unset>'
expect_out 'ENV PI_CONTEXT_ROLE=boss'
# A delegate worker whose argv names an overleg session is still a worker.
run_bare "$WORK/harness" AGENT_SLUG=wrk4 --thinking low --session "$WORK/sessions/overleg.jsonl"
expect_rc 0
expect_out 'ENV PI_WORKER=1'
expect_out 'ENV PI_CONTEXT_ROLE=worker'

# ------------------------------------ 3. the no-marker case: documented, explicit Boss default --
new_case 'no marker and no explicit role: overleg.jsonl is Overleg, anything else is Boss'
run_bare "$WORK/harness" --thinking low --session "$WORK/sessions/boss.jsonl"
expect_rc 0
expect_started
expect_out 'ENV PI_WORKER=<unset>'
expect_out 'ENV PI_CONTEXT_ROLE=boss'
expect_out 'ENV PI_SPACE_ROLE=boss'
run_bare "$WORK/harness" --thinking low --session "$WORK/sessions/overleg.jsonl"
expect_rc 0
expect_out 'ENV PI_WORKER=<unset>'
expect_out 'ENV PI_CONTEXT_ROLE=overleg'
expect_out 'ENV PI_SPACE_ROLE=overleg'
run_bare "$WORK/harness" --thinking low
expect_rc 0
expect_out 'ENV PI_WORKER=<unset>'
expect_out 'ENV PI_CONTEXT_ROLE=boss'
expect_out 'ENV PI_SPACE_ROLE=boss'
# An inherited PI_WORKER=1 from the shell a tab was opened from is cleared for an overleg.jsonl
# session: the Overleg tab is identified by its own saved session, never turned into a worker.
run_bare "$WORK/harness" PI_WORKER=1 --thinking low --session "$WORK/sessions/overleg.jsonl"
expect_rc 0
expect_out 'ENV PI_WORKER=<unset>'
expect_out 'ENV PI_CONTEXT_ROLE=overleg'
expect_out 'ENV PI_SPACE_ROLE=overleg'

# --------------------------------------- 4. retention is computed per space, never inherited ---
new_case 'harness retention=0 is emitted explicitly even when a value is inherited'
run_settings_env -- env --space harness --role boss
expect_rc 0
expect_out 'export PI_CONTEXT_RETENTION=0'
run_settings_env PI_CONTEXT_RETENTION=0 -- env --space harness --role boss
expect_rc 0
expect_out 'export PI_CONTEXT_RETENTION=0'
run_settings_env PI_CONTEXT_RETENTION=1 -- env --space harness --role boss
expect_rc 0
expect_out 'export PI_CONTEXT_RETENTION=0'
expect_no_out 'export PI_CONTEXT_RETENTION=1'

new_case 'another space never gets the harness opt-out and clears an inherited value'
run_settings_env -- env --space other --role boss
expect_rc 0
expect_no_out 'PI_CONTEXT_RETENTION'
run_settings_env PI_CONTEXT_RETENTION=0 -- env --space other --role boss
expect_rc 0
expect_no_out 'export PI_CONTEXT_RETENTION=0'
expect_out 'unset PI_CONTEXT_RETENTION'
run_settings_env PI_CONTEXT_RETENTION=0 -- env --cwd "$WORK/other" --role boss
expect_rc 0
expect_no_out 'export PI_CONTEXT_RETENTION=0'
expect_out 'unset PI_CONTEXT_RETENTION'
run_settings_env PI_CONTEXT_RETENTION=0 -- env --cwd "$WORK/other" --role overleg
expect_rc 0
expect_no_out 'export PI_CONTEXT_RETENTION=0'
expect_out 'unset PI_CONTEXT_RETENTION'
# A harness child inheriting PI_CONTEXT_RETENTION=0, launched in another space, is cleared.
OUT=$(cd "$WORK/harness" && env PI_CONTEXT_RETENTION=0 "$BARE" --thinking low 2>"$WORK/err")
RC=$?
ERR=$(cat "$WORK/err")
expect_rc 0
expect_out 'ENV PI_CONTEXT_RETENTION=0'
OUT=$(cd "$WORK/other" && env PI_CONTEXT_RETENTION=0 "$BARE" --thinking low 2>"$WORK/err")
RC=$?
ERR=$(cat "$WORK/err")
expect_rc 0
expect_out 'ENV PI_CONTEXT_RETENTION=<unset>'
expect_out 'ENV PI_CONTEXT_ROLE=boss'

new_case 'a harness with retention on clears an inherited opt-out'
run_settings unset retention --space harness
expect_rc 0
run_settings_env PI_CONTEXT_RETENTION=0 -- env --space harness --role boss
expect_rc 0
expect_no_out 'export PI_CONTEXT_RETENTION=0'
expect_out 'unset PI_CONTEXT_RETENTION'
run_settings set retention 0 --space harness
expect_rc 0

new_case 'PI_CONTEXT_SAVINGS=0 stays the explicit opt-out and clears an inherited retention too'
run_settings_env PI_CONTEXT_SAVINGS=0 PI_CONTEXT_RETENTION=0 -- env --space harness --role boss
expect_rc 0
expect_no_out 'PI_TOOL_CONTEXT_BUDGET'
expect_no_out 'export PI_CONTEXT_RETENTION=0'
expect_out 'unset PI_CONTEXT_RETENTION'
run_settings_env PI_CONTEXT_SAVINGS=0 -- env --space harness --role boss
expect_rc 0
expect_no_out 'export'

# --------------------------------------------- 5. context-settings failing fails closed, loudly --
new_case 'a failing context-settings env refuses the launch with a warning, never an empty env'
FAKE_FAIL="$WORK/fake-fail"
mkdir -p "$FAKE_FAIL"
cp "$BARE" "$ROOT/bin/pi-resolve.sh" "$FAKE_FAIL/"
cat >"$FAKE_FAIL/context-settings" <<'FAIL'
#!/usr/bin/env bash
printf 'boom: settings unreadable\n' >&2
exit 3
FAIL
chmod +x "$FAKE_FAIL/context-settings" "$FAKE_FAIL/pi-bare"
: >"$PI_STUB_LOG"
OUT=$(cd "$WORK/harness" && env PI_STUB_LOG="$PI_STUB_LOG" "$FAKE_FAIL/pi-bare" --thinking low 2>"$WORK/err")
RC=$?
ERR=$(cat "$WORK/err")
expect_rc 1
expect_not_started
expect_err 'context-settings env failed (exit 3)'
expect_err 'boom: settings unreadable'

new_case 'a missing context-settings refuses the launch with a warning'
FAKE_MISSING="$WORK/fake-missing"
mkdir -p "$FAKE_MISSING"
cp "$BARE" "$ROOT/bin/pi-resolve.sh" "$FAKE_MISSING/"
chmod +x "$FAKE_MISSING/pi-bare"
: >"$PI_STUB_LOG"
OUT=$(cd "$WORK/harness" && env PI_STUB_LOG="$PI_STUB_LOG" "$FAKE_MISSING/pi-bare" --thinking low 2>"$WORK/err")
RC=$?
ERR=$(cat "$WORK/err")
expect_rc 1
expect_not_started
expect_err 'no context-settings at'
expect_err 'refusing to start pi without the context settings'

new_case 'context-settings printing nothing is a failure unless PI_CONTEXT_SAVINGS=0 opts out'
FAKE_SILENT="$WORK/fake-silent"
mkdir -p "$FAKE_SILENT"
cp "$BARE" "$ROOT/bin/pi-resolve.sh" "$FAKE_SILENT/"
printf '#!/usr/bin/env bash\nexit 0\n' >"$FAKE_SILENT/context-settings"
chmod +x "$FAKE_SILENT/context-settings" "$FAKE_SILENT/pi-bare"
: >"$PI_STUB_LOG"
OUT=$(cd "$WORK/harness" && env PI_STUB_LOG="$PI_STUB_LOG" "$FAKE_SILENT/pi-bare" --thinking low 2>"$WORK/err")
RC=$?
ERR=$(cat "$WORK/err")
expect_rc 1
expect_not_started
expect_err 'printed nothing'
: >"$PI_STUB_LOG"
OUT=$(cd "$WORK/harness" && env PI_STUB_LOG="$PI_STUB_LOG" PI_CONTEXT_SAVINGS=0 "$FAKE_SILENT/pi-bare" --thinking low 2>"$WORK/err")
RC=$?
ERR=$(cat "$WORK/err")
expect_rc 0
expect_started
expect_out 'ENV PI_CONTEXT_ROLE=boss'
expect_no_out 'ENV PI_TOOL_CONTEXT_BUDGET=1'

new_case 'context-settings without node is a named failure, not an empty environment'
mkdir -p "$WORK/nonode"
for t in bash env readlink dirname grep cat sed tr uname; do
	p=$(command -v "$t" 2>/dev/null) && ln -sf "$p" "$WORK/nonode/$t"
done
OUT=$(cd "$WORK/harness" && env -i PATH="$WORK/nonode" HOME="$WORK/home" PI_SPACE_ROOT="$WORK/root" \
	"$SETTINGS" env --space harness --role boss 2>"$WORK/err")
RC=$?
ERR=$(cat "$WORK/err")
expect_rc 2
expect_err 'node is not on PATH'
expect_no_out 'PI_CONTEXT_RETENTION'

printf '\n%s: %d passed, %d failed\n' "${0##*/}" "$PASS_N" "$FAIL_N"
[ "$FAIL_N" -eq 0 ]
