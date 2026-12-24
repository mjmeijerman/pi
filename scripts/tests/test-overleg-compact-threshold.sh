#!/usr/bin/env bash
# Tests that the effective Overleg compaction threshold is sixteen thousand tokens for an
# existing session (whose process still carries the old 40000 PI_CONTEXT_MAX_TOKENS snapshot)
# and for a new session, that a per-space override wins over global, and that the guard reads
# the same numbers bin/context-settings prints. Synthetic state under one mktemp -d, no session
# file touched, no model call, no network.
set -uo pipefail
unset PI_CONTEXT_MAX_TOKENS PI_CONTEXT_ROLE PI_SPACE_SLUG PI_CONTEXT_LOOP_GUARD

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
GUARD="$ROOT/agent/extensions/context-loop-guard.ts"
SETTINGS="$ROOT/bin/context-settings"
for f in "$GUARD" "$SETTINGS"; do
	[ -e "$f" ] || {
		printf 'FATAL: %s is missing\n' "$f" >&2
		exit 1
	}
done

WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT
export PI_SPACE_ROOT="$WORK/root"
STATE="$PI_SPACE_ROOT/state"
mkdir -p "$STATE/spaces/demo" "$STATE/spaces/other" "$WORK/proj" "$WORK/other"
printf '{"name":"demo","project":"%s"}\n' "$WORK/proj" >"$STATE/spaces/demo/space.json"
printf '{"name":"other","project":"%s"}\n' "$WORK/other" >"$STATE/spaces/other/space.json"

# threshold <role> <session-file> <cwd> [VAR=VALUE ...] — what the guard resolves for one session.
cat >"$WORK/resolve.mjs" <<'JS'
const [guardPath, role, sessionFile, cwd, ...extra] = process.argv.slice(2);
const env = { PI_SPACE_ROOT: process.env.PI_SPACE_ROOT };
for (const pair of extra) {
	const at = pair.indexOf("=");
	env[pair.slice(0, at)] = pair.slice(at + 1);
}
if (role !== "-") env.PI_CONTEXT_ROLE = role;
const { policyForSession } = await import(new URL("file://" + guardPath).href);
const ctx = {
	cwd,
	sessionManager: {
		getSessionFile: () => sessionFile,
		getCwd: () => cwd,
	},
};
process.stdout.write(String(policyForSession(ctx, env).thresholdTokens) + "\n");
JS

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
expect_threshold() {
	local want=$1 label=$2 got
	got=$(node "$WORK/resolve.mjs" "$GUARD" "$ROLE" "$SESSION" "$CWD" "${EXTRA[@]}" 2>"$WORK/err")
	if [ "$got" = "$want" ]; then pass "$label ($got)"; else fail "$label: expected $want, got '$got'" "stderr: $(cat "$WORK/err")"; fi
}
expect_cli() {
	local want=$1 label=$2 got
	local cli_args=(get "$CLI_KEY")
	[ -z "${CLI_SPACE:-}" ] || cli_args+=(--space "$CLI_SPACE")
	got=$("$SETTINGS" "${cli_args[@]}" 2>"$WORK/err")
	if [ "$got" = "$want" ]; then pass "$label ($got)"; else fail "$label: expected $want, got '$got'" "stderr: $(cat "$WORK/err")"; fi
}
# resolve <role> <session-file> <cwd> [VAR=VALUE ...]
resolve() {
	ROLE=$1
	SESSION=$2
	CWD=$3
	shift 3
	EXTRA=("$@")
}

# --------------------------------------------------------- existing session --
new_case 'existing Overleg session with the old 40000 env snapshot resolves 16000'
resolve overleg "$WORK/overleg.jsonl" "$WORK/proj" PI_CONTEXT_MAX_TOKENS=40000 PI_CONTEXT_LOOP_GUARD=1
expect_threshold 16000 'per-space override wins, then global, then the 16000 Overleg default'
CLI_KEY=overleg_max_context_tokens CLI_SPACE=demo expect_cli 16000 'bin/context-settings agrees with the guard'

new_case 'new Overleg session resolves 16000 without any saved session file'
resolve overleg "$WORK/new-session.jsonl" "$WORK/other" PI_CONTEXT_MAX_TOKENS=40000
expect_threshold 16000 'a new session gets the Overleg default'

new_case 'a session saved as overleg.jsonl resolves 16000 without the role env'
resolve - "$WORK/overleg.jsonl" "$WORK/proj" PI_CONTEXT_MAX_TOKENS=40000
expect_threshold 16000 'the saved session file names the Overleg role'

# ----------------------------------------------------------- global set --
new_case 'a global overleg_max_context_tokens setting wins over the stale env'
"$SETTINGS" set overleg_max_context_tokens 16000 >/dev/null
resolve overleg "$WORK/overleg.jsonl" "$WORK/proj" PI_CONTEXT_MAX_TOKENS=40000
expect_threshold 16000 'global 16000'
CLI_KEY=overleg_max_context_tokens CLI_SPACE= expect_cli 16000 'bin/context-settings agrees'
"$SETTINGS" set overleg_max_context_tokens 42000 >/dev/null
resolve overleg "$WORK/overleg.jsonl" "$WORK/proj" PI_CONTEXT_MAX_TOKENS=40000
expect_threshold 42000 'the file wins over the stale 40000 env, even when it is higher'
"$SETTINGS" set overleg_max_context_tokens 16000 >/dev/null

# ------------------------------------------------------------ space override --
new_case 'a per-space override wins over global'
"$SETTINGS" set overleg_max_context_tokens 24000 --space demo >/dev/null
resolve overleg "$WORK/overleg.jsonl" "$WORK/proj"
expect_threshold 24000 'space demo wins by cwd'
resolve overleg "$WORK/overleg.jsonl" "$WORK/other"
expect_threshold 16000 'the other space keeps the global 16000'
CLI_KEY=overleg_max_context_tokens CLI_SPACE=demo expect_cli 24000 'bin/context-settings reports the space override'
resolve overleg "$WORK/overleg.jsonl" "$WORK/other" PI_SPACE_SLUG=demo
expect_threshold 24000 'PI_SPACE_SLUG names the space directly'
"$SETTINGS" unset overleg_max_context_tokens --space demo >/dev/null

# --------------------------------------------------------------- boss role --
new_case 'Boss and worker sessions keep their own threshold and env fallback'
resolve boss "$WORK/boss.jsonl" "$WORK/proj" PI_CONTEXT_MAX_TOKENS=40000 PI_CONTEXT_LOOP_GUARD=1
expect_threshold 40000 'no max_context_tokens setting: the usable env value is the fallback'
"$SETTINGS" set max_context_tokens 90000 >/dev/null
resolve boss "$WORK/boss.jsonl" "$WORK/proj" PI_CONTEXT_MAX_TOKENS=40000
expect_threshold 90000 'a settings file value wins over the stale env for Boss too'
resolve worker "$WORK/worker.jsonl" "$WORK/proj" PI_CONTEXT_MAX_TOKENS=40000
expect_threshold 90000 'workers share the Boss threshold'
"$SETTINGS" set max_context_tokens 64000 --space demo >/dev/null
resolve boss "$WORK/boss.jsonl" "$WORK/proj"
expect_threshold 64000 'per-space max_context_tokens wins for Boss'
"$SETTINGS" unset max_context_tokens --space demo >/dev/null
"$SETTINGS" unset max_context_tokens >/dev/null
resolve boss "$WORK/boss.jsonl" "$WORK/proj" PI_CONTEXT_MAX_TOKENS=not-a-number
expect_threshold 120000 'an invalid env value leaves the 120000 default'

# --------------------------------------------------- broken settings files --
new_case 'a broken settings file is no setting, never a crash'
printf '{bad' >"$STATE/context-settings.json"
resolve overleg "$WORK/overleg.jsonl" "$WORK/proj" PI_CONTEXT_MAX_TOKENS=40000
expect_threshold 16000 'broken global JSON keeps the 16000 Overleg default'
rm -f "$STATE/context-settings.json"

# ------------------------------------------------------------- read-only --
new_case 'resolving the threshold writes nothing into the state folder'
before=$(find "$PI_SPACE_ROOT" -type f -printf '%p %s\n' | sort)
resolve overleg "$WORK/overleg.jsonl" "$WORK/proj" PI_CONTEXT_MAX_TOKENS=40000
expect_threshold 16000 'resolved after the snapshot'
after=$(find "$PI_SPACE_ROOT" -type f -printf '%p %s\n' | sort)
if [ "$before" = "$after" ]; then pass 'no state file changed'; else fail 'resolving wrote into the state folder' "$before" "$after"; fi

printf '\n%s: %d passed, %d failed\n' "${0##*/}" "$PASS_N" "$FAIL_N"
[ "$FAIL_N" -eq 0 ]
