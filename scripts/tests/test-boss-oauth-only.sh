#!/usr/bin/env bash
# Tests for the Boss's ChatGPT-subscription-only gate and the explicit OpenAI provider flags.
#
# Why these exist: a Boss started with `--model openai/gpt-6.3-astra` while only OpenRouter had
# credentials resolved to `openrouter/openai/gpt-6.3-astra` (pi lets a sole usable provider win) and
# billed $26.16 to a pay-per-use key. Three layers keep that from happening, and each has a case
# here:
#
#   1. the `pi-bare` wrappers (bin/ and the installed scripts/) refuse to start the Boss's astra
#      model unless `pi auth check --provider openai --json` answers `ready` with `oauth`;
#      OpenRouter-only, API-key-only, an invalid credential, an empty answer and a bare
#      `--model=openai/gpt-6.3-astra` are all blocked before pi starts, and no other model is
#      asked about at all;
#   2. the guard rewrites a legacy record that still carries the combined
#      `--model openai/gpt-6.3-astra` into `--provider openai --model gpt-6.3-astra` and opens the
#      Boss with the provider pinned;
#   3. `space new` writes its provider-pinned Boss default (covered in test-space-new.sh).
#
# No network, no real credentials, nothing written outside $WORK: pi is a stub that logs its argv
# and answers `auth check` from a fixture.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
for prog in node bash; do
	command -v "$prog" >/dev/null 2>&1 || {
		printf 'FATAL: %s is not on PATH\n' "$prog" >&2
		exit 1
	}
done

WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT
export HOME="$WORK/home"
mkdir -p "$HOME" "$WORK/stub"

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

# ---------------------------------------------------------------- the stub pi ----------------------
# `pi auth check ...` answers with $STUB_AUTH_JSON and exits $STUB_AUTH_RC, like the real CLI.
# Anything else is a real pi start: it is logged with one argv per line, and nothing else happens.
export STUB_LOG="$WORK/pi.log"
export STUB_AUTH_JSON="$WORK/auth.json"
export STUB_AUTH_RC="$WORK/auth.rc"
cat >"$WORK/stub/pi" <<'STUB'
#!/usr/bin/env bash
if [ "${1:-}" = "auth" ] && [ "${2:-}" = "check" ]; then
	printf '%s\n' "$*" >>"$STUB_LOG.auth"
	cat "$STUB_AUTH_JSON" 2>/dev/null || true
	exit "$(cat "$STUB_AUTH_RC" 2>/dev/null || echo 0)"
fi
printf '%s\n' "$*" >>"$STUB_LOG"
exit 0
STUB
chmod +x "$WORK/stub/pi"
export PI_BIN="$WORK/stub/pi"

reset_stub() { # <auth-json> [rc]
	: >"$STUB_LOG"
	: >"$STUB_LOG.auth"
	printf '%s\n' "$1" >"$STUB_AUTH_JSON"
	printf '%s\n' "${2:-0}" >"$STUB_AUTH_RC"
}
started() { # the argv the stub pi was started with, if any
	cat "$STUB_LOG" 2>/dev/null || true
}
asked_auth() { # how many times the wrapper asked pi about auth
	grep -c . "$STUB_LOG.auth" 2>/dev/null || true
}

run() { OUT=$(timeout 30 "$@" 2>&1); RC=$?; }

OAUTH='{"status":"ready","provider":"openai","authType":"oauth"}'
APIKEY='{"status":"ready","provider":"openai","authType":"api_key"}'
NOTREADY='{"status":"not_ready","provider":"openai","reason":"credentials_not_configured"}'
INVALID='{"status":"invalid","provider":"openai","reason":"invalid_state"}'

for wrapper in "$ROOT/bin/pi-bare" "$ROOT/scripts/pi-bare"; do
	name=${wrapper#"$ROOT"/}

	new_case "$name: OpenAI OAuth lets the Boss start unchanged"
	reset_stub "$OAUTH"
	run "$wrapper" --provider openai --model gpt-6.3-astra --thinking medium
	if [ "$RC" -eq 0 ]; then pass 'the wrapper exits 0'; else fail 'the wrapper refused an OAuth Boss' "$OUT"; fi
	if [ "$(started)" = "--provider openai --model gpt-6.3-astra --thinking medium" ]; then
		pass 'pi is started with the argv it was given'
	else
		fail 'pi did not receive the Boss argv' "$(started)"
	fi
	if [ "$(asked_auth)" = "1" ]; then pass 'pi auth check was asked once, for openai'; else fail "auth check was asked $(asked_auth) times" "$(cat "$STUB_LOG.auth" 2>/dev/null)"; fi
	if grep -qF "auth check --provider openai --json --no-refresh" "$STUB_LOG.auth"; then
		pass 'the check names openai, asks for json and does not refresh'
	else
		fail 'the auth check argv is wrong' "$(cat "$STUB_LOG.auth" 2>/dev/null)"
	fi

	new_case "$name: an OpenAI API key is refused with the /login guidance"
	reset_stub "$APIKEY"
	run "$wrapper" --provider openai --model gpt-6.3-astra --thinking medium
	if [ "$RC" -ne 0 ]; then pass 'the wrapper exits non-zero'; else fail 'the wrapper started pi with an API key' "$(started)"; fi
	if [ -z "$(started)" ]; then pass 'pi was never started: no request can leave'; else fail 'pi was started anyway' "$(started)"; fi
	case $OUT in
	*"ChatGPT-subscription only"*) pass 'the message says the model is subscription only' ;;
	*) fail 'the message does not say subscription only' "$OUT" ;;
	esac
	case $OUT in
	*"an OpenAI API key is configured, not a ChatGPT sign-in"*) pass 'the message names the API key' ;;
	*) fail 'the message does not explain the API key' "$OUT" ;;
	esac
	case $OUT in
	*"/login openai"*) pass 'the message carries the one command that fixes it' ;;
	*) fail 'the message has no /login openai' "$OUT" ;;
	esac
	case $OUT in
	*"No request was sent"*) pass 'the message says nothing was sent' ;;
	*) fail 'the message does not say nothing was sent' "$OUT" ;;
	esac

	new_case "$name: no credential, an invalid credential and an empty answer all fail closed"
	for pair in "not_ready:$NOTREADY:no OpenAI ChatGPT sign-in is configured" "invalid:$INVALID:the stored OpenAI credential is invalid" "empty::the OpenAI sign-in could not be confirmed" "garbage:not json:the OpenAI sign-in could not be confirmed"; do
		label=${pair%%:*}
		rest=${pair#*:}
		json=${rest%:*}
		want=${rest##*:}
		reset_stub "$json"
		run "$wrapper" --model gpt-6.3-astra
		if [ "$RC" -ne 0 ] && [ -z "$(started)" ]; then pass "$label: blocked before pi starts"; else fail "$label: was not blocked" "rc=$RC out=$OUT started=$(started)"; fi
		case $OUT in
		*"$want"*) pass "$label: says why" ;;
		*) fail "$label: expected '$want'" "$OUT" ;;
		esac
	done

	new_case "$name: the legacy combined --model and a thinking suffix are gated too"
	for argv in "--model openai/gpt-6.3-astra --thinking medium" "--model=openai/gpt-6.3-astra:high" "--provider openai --model=gpt-6.3-astra:medium"; do
		reset_stub "$APIKEY"
		read -r -a words <<<"$argv"
		run "$wrapper" "${words[@]}"
		if [ "$RC" -ne 0 ] && [ -z "$(started)" ]; then pass "blocked: $argv"; else fail "not blocked: $argv" "rc=$RC out=$OUT"; fi
		if [ "$(asked_auth)" = "1" ]; then pass "asked auth: $argv"; else fail "did not ask auth: $argv"; fi
	done

	new_case "$name: every unrelated model starts with no auth check at all"
	for argv in "--model deepseek-flash" "--provider deepseek --model deepseek-flash --thinking medium" "--model gpt-6.2-astra" "--model gpt-6.3-astra-healthcare" "--thinking high"; do
		reset_stub "$APIKEY"
		read -r -a words <<<"$argv"
		run "$wrapper" "${words[@]}"
		if [ "$RC" -eq 0 ]; then pass "started: $argv"; else fail "refused an unrelated model: $argv" "$OUT"; fi
		if [ -z "$(started)" ]; then fail "pi was not started: $argv"; else pass "pi started: $argv"; fi
		if [ "$(asked_auth)" = "0" ]; then pass "no auth check: $argv"; else fail "auth check ran for an unrelated model: $argv" "$(cat "$STUB_LOG.auth" 2>/dev/null)"; fi
	done

	new_case "$name: a failed auth check with no output still fails closed"
	reset_stub "" 2
	run "$wrapper" --model gpt-6.3-astra
	if [ "$RC" -ne 0 ] && [ -z "$(started)" ]; then pass 'exit 2 from the check blocks the Boss'; else fail 'a failed check let pi start' "rc=$RC out=$OUT"; fi
done

# ---------------------------------------------------------------- the guard's argv rewrite ----------
GUARD="$ROOT/bin/guard"
BARE="$ROOT/bin/pi-bare"
export PI_SPACE_ROOT="$WORK/root"
export PI_BOSS_ROOT="$WORK/root"
export HERDR_LOG="$WORK/herdr.log"
export HERDR_LS_LOG="$WORK/herdr-ls.log"
export HERDR_SPACES="$WORK/spaces.json"
export PI_HERDR_RESUME_DIR="$WORK/resume"
export PI_SESSIONS_DIR="$WORK/sessions"
mkdir -p "$PI_SPACE_ROOT" "$WORK/resume" "$WORK/sessions" "$PI_SPACE_ROOT/state/spaces"
PATH="$WORK/stub:$PATH"
export PATH
cat >"$WORK/stub/herdr-app" <<'STUB'
#!/usr/bin/env bash
case "$1 $2" in
"ls "*) printf '%s\n' "$*" >>"$HERDR_LS_LOG" ;;
*) printf '%s\n' "$*" >>"$HERDR_LOG" ;;
esac
case "$1 $2" in
"do space.new") printf '{"space":"sp-new","tab":"tb-new","pane":"p-new","terminal":"t-new"}\n' ;;
"do tab.new") printf '{"space":"sp-new","tab":"tb-new","pane":"p-new","terminal":"t-new"}\n' ;;
"ls "*) if [ -f "${HERDR_SPACES:-/nonexistent}" ]; then cat "$HERDR_SPACES"; else printf '{"spaces":[]}\n'; fi ;;
*) printf '{}\n' ;;
esac
STUB
printf '#!/usr/bin/env bash\nexit 0\n' >"$WORK/stub/herdr-resume.mjs"
chmod +x "$WORK/stub/"*
export PI_GUARD_RESUME_SCRIPT="$WORK/stub/herdr-resume.mjs"

sd() { printf '%s' "$PI_SPACE_ROOT/state/spaces/$1"; }
record() { printf '%s' "$(sd "$1")/space.json"; }
herdr() { cat "$HERDR_LOG" 2>/dev/null || true; }
spaces() { printf '%s\n' "$1" >"$HERDR_SPACES"; }
field() {
	node -e '
		const fs = require("fs");
		const j = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
		const v = j[process.argv[2]];
		process.stdout.write(Array.isArray(v) ? JSON.stringify(v) : String(v ?? ""));
	' "$1" "$2"
}
PROJ="$WORK/proj"
mkdir -p "$PROJ" "$WORK/sessions/--proj--"
printf 'x\n' >"$PROJ/a.txt"
SESSION="$WORK/sessions/--proj--/2026-03-01T00-00-00Z_b.jsonl"
printf '{"type":"session","version":3,"id":"x","timestamp":"2026-01-01T00:00:00.000Z","cwd":"%s"}\n' "$PROJ" >"$SESSION"

new_case 'the guard rewrites a legacy combined record to the explicit provider pair'
mkdir -p "$(sd legacy)/reports"
node -e '
	const fs = require("fs"), [file, bare, project] = process.argv.slice(1);
	fs.writeFileSync(file, JSON.stringify({
		name: "legacy", id: "sp-legacy", project, git: false, remote: "", created: "2026-01-01T00:00:00.000Z",
		boss: "Boss", uberboss_tab: "", terminals: [],
		boss_argv: [bare, "--model", "openai/gpt-6.3-astra", "--thinking", "medium"],
		tabs: [{ name: "Boss", folder: project, argv: [bare, "--model", "openai/gpt-6.3-astra", "--thinking", "medium"] }],
	}, null, 2) + "\n");
' "$(record legacy)" "$BARE" "$PROJ"
spaces '{"spaces":[{"id":"sp-legacy","name":"legacy","folder":"'"$PROJ"'","tabs":[{"id":"tb-other","name":"other"}]}]}'
: >"$HERDR_LOG"
: >"$HERDR_LS_LOG"
run "$GUARD" --once --space legacy
if [ "$RC" -eq 0 ]; then pass 'the pass exits 0'; else fail 'the pass failed' "$OUT"; fi
want="[\"$BARE\",\"--provider\",\"openai\",\"--model\",\"gpt-6.3-astra\",\"--thinking\",\"medium\",\"--session\",\"$SESSION\"]"
if [ "$(field "$(record legacy)" boss_argv)" = "$want" ]; then
	pass 'the record now carries --provider openai --model gpt-6.3-astra'
else
	fail 'the record was not migrated' "$(cat "$(record legacy)")"
fi
case $(herdr) in
*"do tab.new --name Boss --space sp-legacy --folder $PROJ --argv [\"$BARE\",\"--provider\",\"openai\",\"--model\",\"gpt-6.3-astra\",\"--thinking\",\"medium\",\"--session\",\"$SESSION\"] --focus false"*)
	pass 'the reopened Boss tab has the provider pinned and the newest session'
	;;
*) fail 'the reopened Boss tab argv is wrong' "$(herdr)" ;;
esac
if printf '%s\n' "$OUT" | grep -qF "boss_argv"; then
	pass 'the pass says what it rewrote'
else
	fail 'the rewrite was silent' "$OUT"
fi

new_case 'a record that already carries the provider pair is left alone'
before="$(field "$(record legacy)" boss_argv)"
: >"$HERDR_LOG"
: >"$HERDR_LS_LOG"
spaces '{"spaces":[{"id":"sp-legacy","name":"legacy","folder":"'"$PROJ"'","tabs":[{"id":"tb-boss","name":"Boss"}]}]}'
run "$GUARD" --once --space legacy
if [ "$RC" -eq 0 ]; then pass 'the pass exits 0'; else fail 'the pass failed' "$OUT"; fi
if [ "$(field "$(record legacy)" boss_argv)" = "$before" ]; then pass 'the boss_argv was not rewritten'; else fail 'an already-canonical argv changed' "$(cat "$(record legacy)")"; fi
if printf '%s\n' "$OUT" | grep -qF "boss_argv"; then fail 'the pass claimed a rewrite of a canonical record' "$OUT"; else pass 'no rewrite reported'; fi

new_case 'an explicit other model keeps its own flags and only gets the thinking default'
mkdir -p "$(sd custom)/reports"
node -e '
	const fs = require("fs"), [file, bare, project] = process.argv.slice(1);
	fs.writeFileSync(file, JSON.stringify({
		name: "custom", id: "sp-custom", project, git: false, remote: "", created: "2026-01-01T00:00:00.000Z",
		boss: "Boss", uberboss_tab: "", terminals: [],
		boss_argv: [bare, "--model", "gpt-6.2-astra"],
		tabs: [{ name: "Boss", folder: project, argv: [bare, "--model", "gpt-6.2-astra"] }],
	}, null, 2) + "\n");
' "$(record custom)" "$BARE" "$PROJ"
spaces '{"spaces":[{"id":"sp-custom","name":"custom","folder":"'"$PROJ"'","tabs":[{"id":"tb-other","name":"other"}]}]}'
: >"$HERDR_LOG"
: >"$HERDR_LS_LOG"
run "$GUARD" --once --space custom
if [ "$RC" -eq 0 ]; then pass 'the pass exits 0'; else fail 'the pass failed' "$OUT"; fi
case $(herdr) in
*"--argv [\"$BARE\",\"--model\",\"gpt-6.2-astra\",\"--thinking\",\"high\""*)
	pass 'the custom model kept its id and got only the thinking default'
	;;
*) fail 'the custom model argv was rewritten' "$(herdr)" ;;
esac
if grep -F 'do tab.new --name Boss' "$HERDR_LOG" | grep -qF -- '--provider'; then
	fail 'a provider flag was added to a non-default model' "$(herdr)"
else
	pass 'no provider flag on a non-default model'
fi

printf '\n%s: %d passed, %d failed\n' "${0##*/}" "$PASS_N" "$FAIL_N"
[ "$FAIL_N" -eq 0 ]
