#!/usr/bin/env bash
# Regression tests for the review findings on PR #472 and its delta (Radar Vol. 35 blip 29):
#   1. role resolution in bin/pi-bare is explicit-role-first: an explicit PI_CONTEXT_ROLE or
#      PI_SPACE_ROLE (boss/overleg) is never overwritten by inherited worker markers, those
#      markers and PI_WORKER are cleared for Boss/Overleg, a real worker marker keeps worker,
#      and the no-marker case is the documented, explicitly exported Boss default (no silent
#      grant); the explicit value is validated as written, before normalising or defaulting,
#      so internal whitespace, tabs, whitespace-only, empty, unknown or conflicting roles fail
#      closed to worker with a warning and never fall back to Boss (m1); a trailing newline or CR
#      on an otherwise valid name is validated before the case fold, so it fails closed too (m1);
#   2. no PI_CONTEXT_RETENTION leak outside the harness: bin/context-settings computes and emits
#      the value per space instead of trusting an inherited PI_CONTEXT_RETENTION, so only a
#      harness space with retention=0 gets 0 and every other space or setting clears an
#      inherited value; explicit --space wins, then an explicit --cwd resolved to its recorded
#      space, then inherited PI_SPACE_SLUG, and an unknown explicit --cwd is a named failure (M1);
#      the same destination and settings validation runs before the PI_CONTEXT_SAVINGS=0
#      opt-out, so an unknown --cwd or broken file fails nonzero with no exports and no pi start;
#   3. the silent config fallback is gone: a missing or failing `context-settings env` warns on
#      stderr and fails closed (exit 1) without starting pi; PI_CONTEXT_SAVINGS=0 stays the one
#      explicit opt-out; a missing settings file uses defaults while an existing unreadable,
#      invalid-JSON or non-object root file is a named failure with its path and reason, never a
#      silent {} and never a partial export (M2).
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

new_case 'm1: explicit roles are validated as written, never whitespace-normalised or defaulted to boss'
for rv in PI_CONTEXT_ROLE PI_SPACE_ROLE; do
	for bad in 'b oss' $'bo\tss' $'\t' '   ' '' ' boss' 'boss ' $'boss\t' 'OVER LEG' 'ops' \
		$'boss\n' $'boss\n\n' $'overleg\n' $'worker\n' $'boss\r' $'overleg\r' $'worker\r' $'boss\noverleg'; do
		run_bare "$WORK/harness" "$rv=$bad" --thinking low
		expect_rc 0
		expect_started
		expect_out 'ENV PI_WORKER=1'
		expect_out 'ENV PI_CONTEXT_ROLE=worker'
		expect_out 'ENV PI_SPACE_ROLE=worker'
		expect_out 'ENV PI_CONTEXT_MAX_TOKENS=120000'
		expect_err 'treating this session as worker'
	done
	for good in boss overleg worker BOSS Overleg; do
		run_bare "$WORK/harness" "$rv=$good" --thinking low
		expect_rc 0
		expect_started
		case $good in
		[Oo][Vv][Ee][Rr][Ll][Ee][Gg]) want=overleg ;;
		[Bb][Oo][Ss][Ss]) want=boss ;;
		*) want=worker ;;
		esac
		expect_out "ENV PI_CONTEXT_ROLE=$want"
		expect_out "ENV PI_SPACE_ROLE=$want"
		if [ "$want" = boss ]; then expect_out 'ENV PI_WORKER=<unset>'; fi
		if [ "$want" = overleg ]; then expect_out 'ENV PI_WORKER=<unset>'; expect_out 'ENV PI_CONTEXT_MAX_TOKENS=16000'; fi
		if [ "$want" = worker ]; then expect_out 'ENV PI_WORKER=1'; fi
	done
done

new_case 'm1: conflicting explicit roles fail closed to worker, agreeing roles are accepted'
for pair in 'boss overleg' 'overleg worker' 'worker boss'; do
	read -r pa pb <<<"$pair"
	run_bare "$WORK/harness" "PI_CONTEXT_ROLE=$pa" "PI_SPACE_ROLE=$pb" --thinking low
	expect_rc 0
	expect_out 'ENV PI_WORKER=1'
	expect_out 'ENV PI_CONTEXT_ROLE=worker'
	expect_out 'ENV PI_SPACE_ROLE=worker'
	expect_err 'conflicting roles'
	expect_err 'treating this session as worker'
done
run_bare "$WORK/harness" PI_CONTEXT_ROLE=boss PI_SPACE_ROLE=overleg AGENT_SLUG=wrk5 PI_WORKER_PORT=3410 --thinking low
expect_rc 0
expect_out 'ENV PI_WORKER=1'
expect_out 'ENV PI_CONTEXT_ROLE=worker'
expect_err 'conflicting roles'
for role in boss overleg worker; do
	run_bare "$WORK/harness" "PI_CONTEXT_ROLE=$role" "PI_SPACE_ROLE=$role" --thinking low
	expect_rc 0
	expect_started
	expect_out "ENV PI_CONTEXT_ROLE=$role"
	expect_out "ENV PI_SPACE_ROLE=$role"
done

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

new_case 'M1: explicit --space leads, then explicit --cwd, then inherited PI_SPACE_SLUG; unknown --cwd is named'
before=$(cd "$WORK/root" && find . -type f -printf '%p %s\n' | sort)
# --space is leading even when both --cwd and PI_SPACE_SLUG conflict.
run_settings_env PI_SPACE_SLUG=other PI_CONTEXT_RETENTION=0 -- env --space harness --cwd "$WORK/other" --role boss
expect_rc 0
expect_out 'export PI_CONTEXT_RETENTION=0'
expect_out 'export PI_CONTEXT_MAX_TOKENS=120000'
run_settings_env PI_SPACE_SLUG=harness PI_CONTEXT_RETENTION=0 -- env --space other --role boss
expect_rc 0
expect_out 'unset PI_CONTEXT_RETENTION'
expect_no_out 'export PI_CONTEXT_RETENTION=0'
# Explicit --cwd beats an inherited slug, in both directions.
run_settings_env PI_SPACE_SLUG=other PI_CONTEXT_RETENTION=1 -- env --cwd "$WORK/harness" --role boss
expect_rc 0
expect_out 'export PI_CONTEXT_RETENTION=0'
run_settings_env PI_SPACE_SLUG=harness PI_CONTEXT_RETENTION=0 -- env --cwd "$WORK/other" --role boss
expect_rc 0
expect_no_out 'export PI_CONTEXT_RETENTION=0'
expect_out 'unset PI_CONTEXT_RETENTION'
expect_out 'export PI_CONTEXT_MAX_TOKENS=120000'
# An unknown explicit --cwd is a named failure, never the inherited harness.
run_settings_env PI_SPACE_SLUG=harness PI_CONTEXT_RETENTION=0 -- env --cwd "$WORK/not-a-space" --role boss
expect_rc 2
expect_no_out 'export '
expect_no_out 'unset PI_CONTEXT_RETENTION'
expect_err 'not the project of a recorded space'
expect_err "$WORK/not-a-space"
# Without an explicit destination the inherited slug, then PWD, still work.
run_settings_env PI_SPACE_SLUG=harness -- env --role boss
expect_rc 0
expect_out 'export PI_CONTEXT_RETENTION=0'
run_settings_env PI_SPACE_SLUG=other PI_CONTEXT_RETENTION=0 -- env --role boss
expect_rc 0
expect_no_out 'export PI_CONTEXT_RETENTION=0'
expect_out 'unset PI_CONTEXT_RETENTION'
run_settings_env PI_CONTEXT_RETENTION=0 -- env --role boss
expect_rc 0
expect_out 'export PI_TOOL_CONTEXT_BUDGET=1'
expect_out 'unset PI_CONTEXT_RETENTION'
# Valid overrides still apply with a destination.
run_settings_env PI_SPACE_SLUG=harness PI_CONTEXT_MAX_TOKENS=7777 -- env --cwd "$WORK/harness" --role boss
expect_rc 0
expect_no_out 'export PI_CONTEXT_MAX_TOKENS'
expect_out 'export PI_CONTEXT_LOOP_GUARD=1'
run_settings_env PI_SPACE_SLUG=harness PI_CONTEXT_SAVINGS=0 -- env --cwd "$WORK/other" --role boss
expect_rc 0
expect_no_out 'export '
after=$(cd "$WORK/root" && find . -type f -printf '%p %s\n' | sort)
if [ "$before" = "$after" ]; then pass 'env calls changed no space settings file'; else fail 'env calls wrote to the space settings' "$before" "$after"; fi

new_case 'PI_CONTEXT_SAVINGS=0 stays the explicit opt-out and clears an inherited retention too'
run_settings_env PI_CONTEXT_SAVINGS=0 PI_CONTEXT_RETENTION=0 -- env --space harness --role boss
expect_rc 0
expect_no_out 'PI_TOOL_CONTEXT_BUDGET'
expect_no_out 'export PI_CONTEXT_RETENTION=0'
expect_out 'unset PI_CONTEXT_RETENTION'
run_settings_env PI_CONTEXT_SAVINGS=0 PI_CONTEXT_RETENTION=1 -- env --space harness --role boss
expect_rc 0
expect_no_out 'export'
expect_out 'unset PI_CONTEXT_RETENTION'
run_settings_env PI_CONTEXT_SAVINGS=0 -- env --space harness --role boss
expect_rc 0
expect_no_out 'export'
expect_no_out 'unset PI_CONTEXT_RETENTION'
# Savings on (explicitly 1) with the same inputs still exports the harness retention opt-out and
# the savings defaults: the opt-out is isolated to PI_CONTEXT_SAVINGS=0, not to retention=0.
run_settings_env PI_CONTEXT_SAVINGS=1 PI_CONTEXT_RETENTION=1 -- env --space harness --role boss
expect_rc 0
expect_out 'export PI_CONTEXT_RETENTION=0'
expect_out 'export PI_TOOL_CONTEXT_BUDGET=1'
expect_no_out 'unset PI_CONTEXT_RETENTION'
# Conflicting inheritance: PI_SPACE_SLUG=other under the opt-out exports nothing at all.
run_settings_env PI_CONTEXT_SAVINGS=0 PI_SPACE_SLUG=other PI_CONTEXT_RETENTION=1 -- env --role boss
expect_rc 0
expect_no_out 'export'
expect_out 'unset PI_CONTEXT_RETENTION'

new_case 'M1: PI_CONTEXT_SAVINGS=0 still validates the destination and the settings first'
# Unknown explicit --cwd fails nonzero without any export, also under the opt-out.
run_settings_env PI_CONTEXT_SAVINGS=0 PI_SPACE_SLUG=harness PI_CONTEXT_RETENTION=0 \
	-- env --cwd "$WORK/not-a-space" --role boss
expect_rc 2
expect_no_out 'export'
expect_no_out 'PI_CONTEXT_RETENTION'
expect_err 'not the project of a recorded space'
expect_err "$WORK/not-a-space"
# A broken settings file is still a named failure, never a silent empty opt-out, and pi is not
# started: the opt-out is not a way to skip reading the configuration.
SAVINGS_BROKEN="$WORK/savings-broken"
mkdir -p "$SAVINGS_BROKEN/state/spaces/harness" "$SAVINGS_BROKEN/harness"
printf '{"name":"harness","kind":"harness","project":"%s"}\n' "$SAVINGS_BROKEN/harness" >"$SAVINGS_BROKEN/state/spaces/harness/space.json"
for body in '{"secret-body":"do-not-print", broken' '[1,2,3]'; do
	printf '%s\n' "$body" >"$SAVINGS_BROKEN/state/spaces/harness/context-settings.json"
	run_settings_env PI_SPACE_ROOT="$SAVINGS_BROKEN" PI_CONTEXT_SAVINGS=0 PI_CONTEXT_RETENTION=0 \
		-- env --space harness --role boss
	expect_rc 2
	expect_no_out 'export'
	expect_no_out 'unset PI_CONTEXT_RETENTION'
	expect_err "$SAVINGS_BROKEN/state/spaces/harness/context-settings.json"
	: >"$PI_STUB_LOG"
	OUT=$(cd "$SAVINGS_BROKEN/harness" && env PI_STUB_LOG="$PI_STUB_LOG" PI_SPACE_ROOT="$SAVINGS_BROKEN" \
		PI_CONTEXT_SAVINGS=0 PI_CONTEXT_RETENTION=0 "$BARE" --thinking low 2>"$WORK/err")
	RC=$?
	ERR=$(cat "$WORK/err")
	expect_rc 1
	expect_not_started
	expect_err "$SAVINGS_BROKEN/state/spaces/harness/context-settings.json"
done
# A corrupt value (retention=7) is also validated under the opt-out, not silently ignored.
printf '{"retention": 7}\n' >"$SAVINGS_BROKEN/state/spaces/harness/context-settings.json"
run_settings_env PI_SPACE_ROOT="$SAVINGS_BROKEN" PI_CONTEXT_SAVINGS=0 PI_CONTEXT_RETENTION=0 \
	-- env --space harness --role boss
expect_rc 2
expect_no_out 'export'
expect_err 'retention must be 0 or 1'
expect_err "$SAVINGS_BROKEN/state/spaces/harness/context-settings.json"
# The same corrupt value fails without the opt-out too: validation does not depend on savings.
run_settings_env PI_SPACE_ROOT="$SAVINGS_BROKEN" -- env --space harness --role boss
expect_rc 2
expect_no_out 'export'
expect_err 'retention must be 0 or 1'
# Positive control: a valid opt-out on the same valid settings still succeeds and exports nothing.
rm -f "$SAVINGS_BROKEN/state/spaces/harness/context-settings.json"
run_settings_env PI_SPACE_ROOT="$SAVINGS_BROKEN" PI_CONTEXT_SAVINGS=0 PI_CONTEXT_RETENTION=0 \
	-- env --space harness --role boss
expect_rc 0
expect_no_out 'export'
expect_out 'unset PI_CONTEXT_RETENTION'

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

# ------------------------------------- 6. settings files: missing is default, broken is named ---
M2="$WORK/m2"
mkdir -p "$M2/state/spaces/harness" "$M2/state/spaces/other" "$M2/harness" "$M2/other"
printf '{"name":"harness","kind":"harness","project":"%s"}\n' "$M2/harness" >"$M2/state/spaces/harness/space.json"
printf '{"name":"other","kind":"project","project":"%s"}\n' "$M2/other" >"$M2/state/spaces/other/space.json"
M2GLOBAL="$M2/state/context-settings.json"
M2SPACE="$M2/state/spaces/harness/context-settings.json"

new_case 'M2: missing optional settings files use defaults and pi starts (positive control)'
rm -f "$M2GLOBAL" "$M2SPACE"
run_settings_env PI_SPACE_ROOT="$M2" -- show --space harness
expect_rc 0
expect_out 'savings=1 (default)'
expect_out 'max_context_tokens=120000 (default)'
run_settings_env PI_SPACE_ROOT="$M2" -- env --space harness --role boss
expect_rc 0
expect_out 'export PI_TOOL_CONTEXT_BUDGET=1'
expect_out 'export PI_CONTEXT_MAX_TOKENS=120000'
run_bare "$M2/harness" PI_SPACE_ROOT="$M2" --thinking low
expect_rc 0
expect_started
expect_out 'ENV PI_CONTEXT_MAX_TOKENS=120000'

new_case 'M2: valid global and space settings files are read (positive control)'
printf '{"max_context_tokens": 91000}\n' >"$M2GLOBAL"
printf '{"max_context_tokens": 92000, "overleg_max_context_tokens": 17000}\n' >"$M2SPACE"
run_settings_env PI_SPACE_ROOT="$M2" -- env --space harness --role boss
expect_rc 0
expect_out 'export PI_CONTEXT_MAX_TOKENS=92000'
run_settings_env PI_SPACE_ROOT="$M2" -- env --space harness --role overleg
expect_rc 0
expect_out 'export PI_CONTEXT_MAX_TOKENS=17000'
run_bare "$M2/harness" PI_SPACE_ROOT="$M2" --thinking low
expect_rc 0
expect_started
expect_out 'ENV PI_CONTEXT_MAX_TOKENS=92000'

new_case 'M2: invalid JSON in the global file is a named failure, never a silent {} or partial export'
printf '{"secret-body":"do-not-print", broken' >"$M2GLOBAL"
rm -f "$M2SPACE"
run_settings_env PI_SPACE_ROOT="$M2" -- env --space harness --role boss
expect_rc 2
expect_no_out 'export '
expect_err "$M2GLOBAL"
expect_err 'invalid JSON'
case $ERR in
*do-not-print*) fail 'stderr echoed the file contents' "$ERR" ;;
*) pass 'stderr carries no file contents' ;;
esac
run_settings_env PI_SPACE_ROOT="$M2" -- show --space harness
expect_rc 2
expect_no_out 'savings='
run_bare "$M2/harness" PI_SPACE_ROOT="$M2" --thinking low
expect_rc 1
expect_not_started
expect_err "$M2GLOBAL"

new_case 'M2: invalid JSON in the space file is a named failure and pi does not start'
printf '{"max_context_tokens": 91000}\n' >"$M2GLOBAL"
printf '{"space-body":"do-not-print", broken' >"$M2SPACE"
run_settings_env PI_SPACE_ROOT="$M2" -- env --space harness --role boss
expect_rc 2
expect_no_out 'export '
expect_err "$M2SPACE"
expect_err 'invalid JSON'
case $ERR in
*do-not-print*) fail 'stderr echoed the space file contents' "$ERR" ;;
*) pass 'stderr carries no space file contents' ;;
esac
run_bare "$M2/harness" PI_SPACE_ROOT="$M2" --thinking low
expect_rc 1
expect_not_started
expect_err "$M2SPACE"

new_case 'M2: a non-object root is refused for the global and space files and pi does not start'
for body in '[1,2,3]' '"text"' 'null' '42' 'true'; do
	printf '%s\n' "$body" >"$M2GLOBAL"
	rm -f "$M2SPACE"
	run_settings_env PI_SPACE_ROOT="$M2" -- env --space harness --role boss
	expect_rc 2
	expect_no_out 'export '
	expect_err "$M2GLOBAL"
	expect_err 'root must be a JSON object'
	run_bare "$M2/harness" PI_SPACE_ROOT="$M2" --thinking low
	expect_rc 1
	expect_not_started
done
printf '{"max_context_tokens": 91000}\n' >"$M2GLOBAL"
printf '[1,2,3]\n' >"$M2SPACE"
run_settings_env PI_SPACE_ROOT="$M2" -- env --space harness --role boss
expect_rc 2
expect_err "$M2SPACE"
expect_err 'root must be a JSON object'
run_bare "$M2/harness" PI_SPACE_ROOT="$M2" --thinking low
expect_rc 1
expect_not_started
expect_err "$M2SPACE"

new_case 'M2: an existing unreadable settings file is a named failure, never a silent {}'
for target in global space; do
	printf '{"max_context_tokens": 91000}\n' >"$M2GLOBAL"
	printf '{"max_context_tokens": 92000}\n' >"$M2SPACE"
	if [ "$target" = global ]; then file=$M2GLOBAL; else file=$M2SPACE; fi
	chmod 000 "$file"
	if [ -r "$file" ]; then
		pass "unreadable $target fixture not enforced (privileged reader)"
	else
		run_settings_env PI_SPACE_ROOT="$M2" -- env --space harness --role boss
		expect_rc 2
		expect_no_out 'export '
		expect_err "$file"
		expect_err 'cannot read'
		run_bare "$M2/harness" PI_SPACE_ROOT="$M2" --thinking low
		expect_rc 1
		expect_not_started
		expect_err "$file"
	fi
	chmod 600 "$file"
done

new_case 'M2: set refuses an invalid settings file and leaves it untouched'
printf '{"secret-body":"do-not-print", broken' >"$M2GLOBAL"
before_global=$(cat "$M2GLOBAL")
run_settings_env PI_SPACE_ROOT="$M2" -- set max_context_tokens 50000
expect_rc 2
expect_err "$M2GLOBAL"
expect_err 'invalid JSON'
if [ "$(cat "$M2GLOBAL")" = "$before_global" ]; then pass 'the broken file was left untouched'; else fail 'set overwrote the broken file'; fi


new_case 'M1: every present value in both layers is validated before selection (per key)'
M1="$WORK/m1-layers"
mkdir -p "$M1/state/spaces/harness" "$M1/state/spaces/other" "$M1/harness" "$M1/other"
printf '{"name":"harness","kind":"harness","project":"%s"}\n' "$M1/harness" >"$M1/state/spaces/harness/space.json"
printf '{"name":"other","kind":"project","project":"%s"}\n' "$M1/other" >"$M1/state/spaces/other/space.json"
M1G="$M1/state/context-settings.json"
M1S="$M1/state/spaces/harness/context-settings.json"
set_m1() { printf '{"%s": %s}\n' "$2" "$3" >"$1"; }
for spec in \
	'savings 0 1 1 7' \
	'retention 0 1 1 7' \
	'max_context_tokens 91000 92000 120000 0' \
	'overleg_max_context_tokens 17000 18000 16000 -1'; do
	read -r key sval gval def invnum <<<"$spec"
	for inv in "$invnum" '"do-not-print"'; do
		# Valid space behind an invalid global: the global value is overridden but still
		# corrupt, so show, env and the opt-out env all fail nonzero with no stdout.
		set_m1 "$M1S" "$key" "$sval"
		set_m1 "$M1G" "$key" "$inv"
		run_settings_env PI_SPACE_ROOT="$M1" -- show --space harness --json
		expect_rc 2
		expect_no_out "$key"
		expect_err 'invalid global context settings'
		expect_err "$M1G"
		expect_err "$key must be"
		case $ERR in
		*do-not-print*) fail "stderr echoed $key contents" "$ERR" ;;
		*) pass "stderr carries no $key contents" ;;
		esac
		run_settings_env PI_SPACE_ROOT="$M1" -- env --space harness --role boss
		expect_rc 2
		expect_no_out 'export '
		expect_no_out ': context-settings-ok'
		expect_err "$M1G"
		expect_err "$key must be"
		run_settings_env PI_SPACE_ROOT="$M1" PI_CONTEXT_SAVINGS=0 PI_CONTEXT_RETENTION=0 \
			-- env --space harness --role boss
		expect_rc 2
		expect_no_out 'export '
		expect_no_out 'unset PI_CONTEXT_RETENTION'
		expect_err "$M1G"

		# Invalid space behind a valid global: the space value is overridden by selection
		# only if valid; corrupt space fails named, with no partial output.
		set_m1 "$M1S" "$key" "$inv"
		set_m1 "$M1G" "$key" "$gval"
		run_settings_env PI_SPACE_ROOT="$M1" -- show --space harness --json
		expect_rc 2
		expect_no_out "$key"
		expect_err 'invalid space context settings'
		expect_err "$M1S"
		expect_err "$key must be"
		run_settings_env PI_SPACE_ROOT="$M1" -- env --space harness --role boss
		expect_rc 2
		expect_no_out 'export '
		expect_no_out ': context-settings-ok'
		expect_err "$M1S"
		expect_err "$key must be"
	done

	# Both layers valid and different: the space value and its source win; removing the space
	# key falls back to global, removing both falls back to the default.
	set_m1 "$M1S" "$key" "$sval"
	set_m1 "$M1G" "$key" "$gval"
	run_settings_env PI_SPACE_ROOT="$M1" -- show --space harness
	expect_rc 0
	expect_out "$key=$sval (space)"
	rm -f "$M1S"
	run_settings_env PI_SPACE_ROOT="$M1" -- show --space harness
	expect_rc 0
	expect_out "$key=$gval (global)"
	rm -f "$M1G"
	run_settings_env PI_SPACE_ROOT="$M1" -- show --space harness
	expect_rc 0
	expect_out "$key=$def (default)"
done

new_case 'M1: env honours the valid space value per key and still validates under the opt-out'
set_m1 "$M1S" savings 0
set_m1 "$M1G" savings 1
run_settings_env PI_SPACE_ROOT="$M1" -- env --space harness --role boss
expect_rc 0
expect_no_out 'export PI_TOOL_CONTEXT_BUDGET=1'
set_m1 "$M1S" savings 1
set_m1 "$M1G" savings 0
run_settings_env PI_SPACE_ROOT="$M1" -- env --space harness --role boss
expect_rc 0
expect_out 'export PI_TOOL_CONTEXT_BUDGET=1'
set_m1 "$M1S" retention 0
set_m1 "$M1G" retention 1
run_settings_env PI_SPACE_ROOT="$M1" -- env --space harness --role boss
expect_rc 0
expect_out 'export PI_CONTEXT_RETENTION=0'
printf '{"max_context_tokens": 91000, "overleg_max_context_tokens": 17000}\n' >"$M1S"
printf '{"max_context_tokens": 92000, "overleg_max_context_tokens": 18000}\n' >"$M1G"
run_settings_env PI_SPACE_ROOT="$M1" -- env --space harness --role boss
expect_rc 0
expect_out 'export PI_CONTEXT_MAX_TOKENS=91000'
run_settings_env PI_SPACE_ROOT="$M1" -- env --space harness --role overleg
expect_rc 0
expect_out 'export PI_CONTEXT_MAX_TOKENS=17000'
rm -f "$M1S"
run_settings_env PI_SPACE_ROOT="$M1" PI_CONTEXT_SAVINGS=0 PI_CONTEXT_RETENTION=0 -- env --space harness --role boss
expect_rc 0
expect_no_out 'export '
expect_out 'unset PI_CONTEXT_RETENTION'
rm -f "$M1G"
run_settings_env PI_SPACE_ROOT="$M1" -- env --space harness --role boss
expect_rc 0
expect_out 'export PI_TOOL_CONTEXT_BUDGET=1'
expect_out 'export PI_CONTEXT_MAX_TOKENS=120000'

printf '\n%s: %d passed, %d failed\n' "${0##*/}" "$PASS_N" "$FAIL_N"
[ "$FAIL_N" -eq 0 ]
