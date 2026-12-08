#!/usr/bin/env bash
# notify: the webhook is a secret, so every test here uses a fake one.
#
# Why these exist: `bin/notify` posts to a URL that must never be printed, logged, committed or put
# in a command line a model reads, and it never fails a caller — a fresh install with no webhook is
# silent, not broken. Both of those are properties of the script, not of a review, so a `curl` shim
# on PATH records the argv and the stdin payload and the assertions read them:
#
#   the shim   writes one file per call (argv, then the payload on stdin) and prints the HTTP code
#              the case asked for, so no request leaves the machine and no webhook URL is real
#   the log    one line per run in $SPACE_STATE/notify.log, which is where "skipped" and
#              "<webhook-redacted>" are checked
#   --set      fed on stdin (a pipe is not a terminal, so the prompt is a plain read) with a fake
#              URL; the assertion is that no part of it reaches stdout or stderr, and mode 600
#
# Cheap on purpose: no network, no node for cases 1, 2, 4, 5, 6. Case 3 decodes the payload as JSON
# to measure its content in characters, which is the limit Discord actually enforces.
set -uo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
NOTIFY="$ROOT_DIR/bin/notify"

WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT

PASS_N=0
FAIL_N=0
CASE_N=0
CASE=""
OUT=""
ERR=""
STATUS=0

pass() { PASS_N=$((PASS_N + 1)); printf 'ok   %s: %s\n' "$CASE" "$1"; }
fail() {
	FAIL_N=$((FAIL_N + 1))
	printf 'FAIL %s: %s\n' "$CASE" "$1"
	shift
	while [ "$#" -gt 0 ]; do printf '       %s\n' "$1"; shift; done
}

case_start() {
	CASE_N=$((CASE_N + 1))
	CASE=$1
	DIR="$WORK/case$CASE_N"
	mkdir -p "$DIR/root/state" "$DIR/stub"
	OUT=""
	ERR=""
	STATUS=0
	SPACE_ROOT="$DIR/root"
	CALLS="$DIR/calls"
	rm -f -- "$CALLS" "$CALLS.stdin"
	export PI_SPACE_ROOT="$SPACE_ROOT"
	unset PI_NOTIFY_WEBHOOK
	# The suite runs in whatever shell started it, and a worker's shell carries the markers that
	# gate a post; every case below except the "not a boss" ones is a Boss, so they are cleared
	# here and set per-case with `env` where a worker's shell is what is being tested.
	unset AGENT_SLUG PI_WORKER_PORT PI_WORKER_PORTS PI_SELF_LEARN PI_SELF_LEARN_SLUG PI_DELEGATE_SLUG
	unset PI_NOTIFY_FORCE
	export CURL_OUT="$CALLS"
	export CURL_HTTP_CODE=204
	export CURL_EXIT=0
	unset CURL_STDERR
}

# run — the command's verdict in STATUS, its two streams in OUT and ERR.
run() {
	local out err
	out="$DIR/out"
	err="$DIR/err"
	"$@" >"$out" 2>"$err"
	STATUS=$?
	OUT=$(cat "$out")
	ERR=$(cat "$err")
}

expect_rc() { # <what> <want>
	if [ "$STATUS" = "$2" ]; then pass "$1"; else fail "$1" "exit was $STATUS, wanted $2" "stderr: $ERR"; fi
}

out_has() { # <needle> <what>
	case $OUT in
	*"$1"*) pass "$2" ;;
	*) fail "$2" "stdout did not contain: $1" "stdout: $OUT" ;;
	esac
}

err_has() {
	case $ERR in
	*"$1"*) pass "$2" ;;
	*) fail "$2" "stderr did not contain: $1" "stderr: $ERR" ;;
	esac
}

out_hasnt() {
	case $OUT in
	*"$1"*) fail "$2" "stdout contained: $1" "stdout: $OUT" ;;
	*) pass "$2" ;;
	esac
}

err_hasnt() {
	case $ERR in
	*"$1"*) fail "$2" "stderr contained: $1" "stderr: $ERR" ;;
	*) pass "$2" ;;
	esac
}

log_file() { printf '%s/state/notify.log' "$SPACE_ROOT"; }

log_has() {
	if [ -f "$(log_file)" ] && grep -qF -- "$1" "$(log_file)"; then pass "$2"; else fail "$2" "log did not contain: $1" "log: $(cat "$(log_file)" 2>/dev/null)"; fi
}

log_hasnt() {
	if [ -f "$(log_file)" ] && grep -qF -- "$1" "$(log_file)"; then fail "$2" "log contained: $1" "log: $(cat "$(log_file)")"; else pass "$2"; fi
}

# mode_of <file> — the permission bits, GNU first and BSD second.
mode_of() { stat -c %a -- "$1" 2>/dev/null || stat -f %Lp -- "$1" 2>/dev/null; }

# ---------------------------------------------------------------------------
# The curl shim: one file per call — the argv, blank line, then the payload from stdin — and the
# HTTP code the case asked for on stdout. Nothing is sent anywhere.
cat >"$WORK/stub-curl" <<'SHIM'
#!/bin/sh
out=${CURL_OUT:?the test did not say where to record the call}
{
	printf 'call\n'
	for a in "$@"; do printf '%s\n' "$a"; done
	printf 'stdin\n'
	cat
} >"$out"
[ -n "${CURL_STDERR:-}" ] && printf '%s\n' "$CURL_STDERR" >&2
printf '%s' "${CURL_HTTP_CODE:-204}"
exit "${CURL_EXIT:-0}"
SHIM
chmod 755 "$WORK/stub-curl"
mkdir -p "$WORK/bin"
cp "$WORK/stub-curl" "$WORK/bin/curl"
chmod 755 "$WORK/bin/curl"
PATH="$WORK/bin:$PATH"
export PATH

WEBHOOK="https://discord.com/api/webhooks/1234/test-token"

# ---------------------------------------------------------------------------
case_start "no webhook configured is silent, not broken"
run "$NOTIFY" "π klaar" "harness · pi"
expect_rc "a machine with no webhook exits 0" 0
err_has "skipped: no webhook" "the skip is said once, on stderr"
log_has "skipped" "the log records the skip"
log_has "no-webhook" "the log names why"
if [ -f "$CALLS" ]; then fail "curl was never called" "the shim recorded a call"; else pass "curl was never called"; fi

# ---------------------------------------------------------------------------
case_start "--dry-run prints the payload and sends nothing"
export PI_NOTIFY_WEBHOOK="$WEBHOOK"
run "$NOTIFY" --dry-run "π klaar" "harness · pi"
expect_rc "--dry-run exits 0" 0
out_has '{"username":"π","content":"π klaar\nharness · pi"}' "the payload is the documented JSON on one line"
if [ -f "$CALLS" ]; then fail "curl was never called" "the shim recorded a call"; else pass "curl was never called"; fi

# ---------------------------------------------------------------------------
case_start "a 2100-character body is cut below Discord's 2000 cap, on a character boundary"
BODY=$(printf 'é%.0s' {1..1400})$(printf '🙂%.0s' {1..700})
run "$NOTIFY" --dry-run "π klaar" "$BODY"
expect_rc "--dry-run exits 0" 0
if command -v node >/dev/null 2>&1; then
	verdict=$(printf '%s' "$OUT" | node -e '
		let raw = "";
		process.stdin.on("data", (d) => (raw += d)).on("end", () => {
			const payload = JSON.parse(raw);
			const content = payload.content;
			const chars = [...content].length;
			const ok = chars <= 1900 && payload.username === "π";
			process.stdout.write(ok ? `ok ${chars}` : `bad ${chars}`);
		});')
	case $verdict in
	ok*) pass "the body is valid JSON, ${verdict#ok } characters, at most 1900" ;;
	*) fail "the payload is at most 1900 characters and valid UTF-8" "verdict: $verdict" ;;
	esac
else
	fail "the body is measured in characters" "node is missing, so the JSON could not be decoded"
fi

# ---------------------------------------------------------------------------
case_start "a failing webhook never fails the caller, and the URL is redacted"
export PI_NOTIFY_WEBHOOK="$WEBHOOK"
export CURL_EXIT=22
export CURL_STDERR="curl: (22) 404 from https://discord.com/api/webhooks/1234/test-token"
run "$NOTIFY" "π klaar" "harness · pi"
expect_rc "a curl failure still exits 0" 0
err_has "failed" "the failure is named on stderr"
err_has "<webhook-redacted>" "stderr shows the redaction marker"
err_hasnt "discord.com/api/webhooks" "stderr holds no webhook URL"
log_has "<webhook-redacted>" "the log shows the redaction marker"
log_hasnt "discord.com/api/webhooks" "the log holds no webhook URL"
log_has "failed" "the log records the failure"

# ---------------------------------------------------------------------------
case_start "the environment wins over state/notify.json"
printf '{"discord_webhook":"%s"}\n' "https://discord.com/api/webhooks/from-the-file" >"$SPACE_ROOT/state/notify.json"
chmod 600 "$SPACE_ROOT/state/notify.json"
export PI_NOTIFY_WEBHOOK="https://discord.com/api/webhooks/from-the-env"
run "$NOTIFY" "π klaar" "harness · pi"
expect_rc "a post with a webhook exits 0" 0
if grep -qF "from-the-env" "$CALLS" 2>/dev/null; then pass "--set/PI_NOTIFY_WEBHOOK reached curl"; else fail "--set/PI_NOTIFY_WEBHOOK reached curl" "the shim saw no env URL" "$(cat "$CALLS" 2>/dev/null)"; fi
if grep -qF "from-the-file" "$CALLS" 2>/dev/null; then fail "the file's URL was not used" "the shim saw the file's URL"; else pass "the file's URL was not used"; fi

# ---------------------------------------------------------------------------
case_start "--set writes a 600-mode file and prints no part of the URL"
unset PI_NOTIFY_WEBHOOK
printf '%s\n' "$WEBHOOK" | "$NOTIFY" --set >"$DIR/out" 2>"$DIR/err"
STATUS=$?
OUT=$(cat "$DIR/out")
ERR=$(cat "$DIR/err")
expect_rc "--set with an https URL exits 0" 0
out_has "notify.json" "stdout names the file it wrote"
out_hasnt "test-token" "stdout holds no part of the URL"
err_hasnt "test-token" "stderr holds no part of the URL"
out_hasnt "$WEBHOOK" "stdout does not hold the URL"
if [ -f "$SPACE_ROOT/state/notify.json" ]; then pass "the file exists"; else fail "the file exists" "no notify.json"; fi
mode=$(mode_of "$SPACE_ROOT/state/notify.json")
if [ "$mode" = "600" ]; then pass "the file is mode 600"; else fail "the file is mode 600" "mode was ${mode:-unknown}"; fi
if grep -qF "test-token" "$SPACE_ROOT/state/notify.json" 2>/dev/null; then pass "the URL is in the file, where it belongs"; else fail "the URL is in the file" "the file holds no URL"; fi

# ---------------------------------------------------------------------------
case_start "--set refuses a non-https URL and writes nothing"
rm -f -- "$SPACE_ROOT/state/notify.json"
printf 'ftp://example.invalid/webhook\n' | "$NOTIFY" --set >"$DIR/out" 2>"$DIR/err"
STATUS=$?
OUT=$(cat "$DIR/out")
ERR=$(cat "$DIR/err")
expect_rc "--set with ftp exits non-zero" 2
err_has "refused" "the refusal is named"
if [ -f "$SPACE_ROOT/state/notify.json" ]; then fail "nothing was written" "notify.json exists"; else pass "nothing was written"; fi

# ---------------------------------------------------------------------------
# Only a Boss posts. A worker's shell carries one of these markers, and its news reaches its Boss
# through `notify-boss`; a worker that calls this anyway must post nothing and fail nothing.
case_start "a worker shell posts nothing and says which marker decided it"
export PI_NOTIFY_WEBHOOK="$WEBHOOK"
run env PI_WORKER_PORT=3400 "$NOTIFY" "π klaar" "harness · pi"
expect_rc "a worker that calls notify exits 0" 0
err_has "skipped: not a boss" "the skip is said on stderr"
err_has "PI_WORKER_PORT" "the marker that decided it is named"
log_has "skipped π klaar not-a-boss" "the log records the skip against the title"
log_has "not-a-boss-PI_WORKER_PORT" "the log names the marker"
out_hasnt "ok:" "nothing was posted"
if [ -f "$CALLS" ]; then fail "curl was never called" "the shim recorded a call"; else pass "curl was never called"; fi

# ---------------------------------------------------------------------------
case_start "--force posts from a worker shell, on purpose"
export PI_NOTIFY_WEBHOOK="$WEBHOOK"
run env PI_WORKER_PORT=3400 "$NOTIFY" --force "π klaar" "harness · pi"
expect_rc "--force in a worker shell exits 0" 0
out_has "ok:" "--force posted anyway"
if [ -f "$CALLS" ]; then pass "curl was called under --force"; else fail "curl was called under --force" "the shim saw no call"; fi

# ---------------------------------------------------------------------------
case_start "--dry-run under a worker marker prints no payload"
run env AGENT_SLUG=w "$NOTIFY" --dry-run "π klaar" "harness · pi"
expect_rc "--dry-run in a worker shell exits 0" 0
out_hasnt "content" "no payload was built or printed"
err_has "skipped: not a boss (AGENT_SLUG)" "the skip names AGENT_SLUG"
if [ -f "$CALLS" ]; then fail "curl was never called" "the shim recorded a call"; else pass "curl was never called"; fi

# ---------------------------------------------------------------------------
# ---------------------------------------------------------------------------
printf '\n%d passed, %d failed in %d cases\n' "$PASS_N" "$FAIL_N" "$CASE_N"
[ "$FAIL_N" -eq 0 ]
