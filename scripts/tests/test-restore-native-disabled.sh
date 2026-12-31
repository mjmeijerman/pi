#!/usr/bin/env bash
# test-restore-native-disabled — harness Pi uses only its own session restore, so native OSC 7577
# restore is switched off for it: the terminal's `OSC7577_TOKEN` is dropped in the child right
# before the exec of pi or the sandbox runner, in every harness start path:
#   bin/pi-bare, scripts/pi-bare, bin/pi-sandboxed, bin/pi-nonet and scripts/agent-pane.sh
# (the runner line for sandboxed/non-sandboxed visible tabs, --space tabs and the hidden hc run).
#
# Radar basis: #1 agent sandboxing (Adopt) — the harness still starts every worker through its
# sandbox wrapper and keeps its role/wrapper/space identity; only the native resume token is gone.
#
# Everything here is SIMULATED offline in one mktemp -d: stub pi, stub sandbox runner, stub hc and
# stub herdr-app under an isolated HOME/PI_SPACE_ROOT. Nothing touches a live tab, session,
# herdr/hc core, configuration or a restart, and nothing is measured live.
set -uo pipefail
unset AGENT_SLUG PI_WORKER PI_WORKER_PORT PI_WORKER_PORTS PI_SELF_LEARN PI_SELF_LEARN_SLUG \
	PI_DELEGATE_SLUG PI_BARE PI_SPACE_SLUG PI_SPACE_ROLE PI_CONTEXT_ROLE OSC7577_TOKEN \
	PI_CONTEXT_SAVINGS PI_CONTEXT_MAX_TOKENS

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
BARE="$ROOT/bin/pi-bare"
LEGACY_BARE="$ROOT/scripts/pi-bare"
SANDBOXED="$ROOT/bin/pi-sandboxed"
NONET="$ROOT/bin/pi-nonet"
PANE="$ROOT/scripts/agent-pane.sh"
RESUME="$ROOT/scripts/herdr-resume.mjs"
for prog in "$BARE" "$LEGACY_BARE" "$SANDBOXED" "$NONET" "$PANE"; do
	if [ ! -x "$prog" ]; then
		printf 'FATAL: %s is missing or not executable\n' "$prog" >&2
		exit 1
	fi
done

WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT
export HOME="$WORK/home"
export PI_SPACE_ROOT="$WORK/root"
mkdir -p "$HOME" "$WORK/harness" "$WORK/other" "$WORK/bin" "$WORK/sessions" "$WORK/root/state/spaces/harness"
printf '{"name":"harness","id":"sp-harness","kind":"harness","project":"%s"}\n' "$WORK/harness" >"$WORK/root/state/spaces/harness/space.json"

# A simulated token value, never a real one: the point is that it does not reach the child.
SIM_TOKEN="simulated-osc7577-token"

cat >"$WORK/bin/pi" <<'STUB'
#!/usr/bin/env bash
if [ "${1:-}" = "auth" ]; then printf '{"status":"ready","authType":"oauth"}\n'; exit 0; fi
for v in PI_BARE PI_WORKER PI_CONTEXT_ROLE PI_SPACE_ROLE AGENT_SLUG; do
	printf 'ENV %s=%s\n' "$v" "$(eval "printf '%s' \"\${$v-<unset>}\"")"
done
printf 'ENV OSC7577_TOKEN=%s\n' "${OSC7577_TOKEN-<unset>}"
if [ -n "${OSC7577_TOKEN-}" ]; then printf 'PI_NATIVE_RESUME=offered\n'; else printf 'PI_NATIVE_RESUME=none\n'; fi
printf 'ARGV %s\n' "$*"
STUB
cat >"$WORK/bin/sandbox-stub" <<'STUB'
#!/usr/bin/env bash
printf 'SANDBOX PI_WORKER=%s PI_BARE=%s ARGS=%s\n' "${PI_WORKER-<unset>}" "${PI_BARE-<unset>}" "$*"
printf 'SANDBOX OSC7577_TOKEN=%s\n' "${OSC7577_TOKEN-<unset>}"
if [ -n "${OSC7577_TOKEN-}" ]; then printf 'PI_NATIVE_RESUME=offered\n'; else printf 'PI_NATIVE_RESUME=none\n'; fi
STUB
cat >"$WORK/bin/herdr-app" <<'STUB'
#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (process.env.FAKE_HERDR_LOG) fs.appendFileSync(process.env.FAKE_HERDR_LOG, JSON.stringify(args) + "\n");
if (args[0] === "status") { process.stdout.write('{"space":"sp-before","tab":"tb-before","focused_pane":"p1"}\n'); process.exit(0); }
if (args[0] === "do" && args[1] === "space.new") { process.stdout.write('{"space":"s9","tab":"t2","terminal":"t14z"}\n'); process.exit(0); }
if (args[0] === "do" && args[1] === "tab.new") { process.stdout.write('{"tab":"t2","terminal":"t14z"}\n'); process.exit(0); }
if (args[0] === "do" && (args[1] === "space.select" || args[1] === "tab.select")) process.exit(0);
process.exit(0);
STUB
cat >"$WORK/bin/hc" <<'STUB'
#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const log = process.env.FAKE_HC_LOG;
const calls = fs.existsSync(log) ? JSON.parse(fs.readFileSync(log, "utf8")) : [];
calls.push(args);
fs.writeFileSync(log, JSON.stringify(calls));
const sent = calls.filter((call) => call[0] === "send").length;
if (args[0] === "read") { process.stdout.write("escape interrupt   /commands\n"); process.exit(0); }
if (args[0] === "ls") { process.stdout.write('{"terminals":[{"address":"t14z","agent":"pi","state":"live"},{"address":"t7w","agent":"pi","state":"live"}]}\n'); process.exit(0); }
if (args[0] === "run") { process.stdout.write('{"address":"t14z"}\n'); process.exit(0); }
if (args[0] === "server") { process.stdout.write('{"core":{"id":"scratch"},"live":1}\n'); process.exit(0); }
if (args[0] === "get") {
	// agent-pane's task probe reads an opaque answer, like the visible-tab fixture: the send is
	// recorded and accepted without claiming to know what is on the pane.
	if (process.env.FAKE_HC_GET_OPAQUE === "1") { process.stdout.write('{}\n'); process.exit(0); }
	// A recovered shell until the restore line is sent, then a running pi; FAKE_HC_SHELL_ONLY
	// keeps answering a shell, to prove the per-boot mark alone stops a second start.
	if (process.env.FAKE_HC_SHELL_ONLY === "1" || sent === 0) {
		process.stdout.write('{"state":"live","argv":["/usr/bin/zsh"],"foreground":{"argv":["/usr/bin/zsh"],"name":"/usr/bin/zsh","pid":' + process.pid + '}}\n');
	} else {
		process.stdout.write('{"state":"live","argv":["pi"],"foreground":{"argv":["pi"],"name":"pi","pid":1}}\n');
	}
	process.exit(0);
}
if (args[0] === "send") { process.stdout.write('{"sent":true}\n'); process.exit(0); }
process.stdout.write('{}\n');
process.exit(0);
STUB
chmod +x "$WORK/bin/pi" "$WORK/bin/sandbox-stub" "$WORK/bin/herdr-app" "$WORK/bin/hc"
export PI_BIN="$WORK/bin/pi"
export PI_BOSS_PISANDBOX="$WORK/bin/sandbox-stub"
NODE_DIR="$(dirname "$(command -v node)")"
BASE_PATH="$NODE_DIR:/usr/local/bin:/usr/bin:/bin"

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
expect_out() {
	case $OUT in
	*"$1"*) pass "output has '$1'" ;;
	*) fail "output is missing '$1'" "$OUT" ;;
	esac
}
expect_no_out() {
	case $OUT in
	*"$1"*) fail "output unexpectedly has '$1'" "$OUT" ;;
	*) pass "output does not have '$1'" ;;
	esac
}

# run_clean <program> [VAR=VALUE ...] [--] [args...] — start with only HOME/PATH/PI_* plus the
# caller's explicit env, so an inherited OSC7577_TOKEN can only be the one we set on purpose.
run_clean() {
	local prog=$1 envs=() argv=()
	shift
	while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do
		envs+=("$1")
		shift
	done
	[ "$#" -eq 0 ] || shift
	argv+=("$@")
	OUT=$(env -i HOME="$HOME" PATH="$BASE_PATH" PI_BIN="$PI_BIN" PI_SPACE_ROOT="$PI_SPACE_ROOT" \
		PI_BOSS_PISANDBOX="$PI_BOSS_PISANDBOX" "${envs[@]+"${envs[@]}"}" \
		"$prog" "${argv[@]}" 2>&1)
	RC=$?
}

# --- 1. the launchers: token dropped right before the exec, markers intact -----------------------

new_case "bin/pi-bare (Boss) drops OSC7577_TOKEN and keeps PI_BARE + boss role"
run_clean "$BARE" OSC7577_TOKEN="$SIM_TOKEN" -- --session "$WORK/sessions/boss.jsonl" --thinking low
[ "$RC" = 0 ] || fail "exit $RC" "$OUT"
expect_out 'ENV PI_BARE=1'
expect_out 'ENV PI_CONTEXT_ROLE=boss'
expect_out 'ENV PI_SPACE_ROLE=boss'
expect_out 'ENV PI_WORKER=<unset>'
expect_out 'ENV OSC7577_TOKEN=<unset>'
expect_out 'PI_NATIVE_RESUME=none'
expect_no_out "$SIM_TOKEN"

new_case "bin/pi-bare (Overleg) drops OSC7577_TOKEN and keeps the Overleg role"
run_clean "$BARE" OSC7577_TOKEN="$SIM_TOKEN" -- --session "$WORK/sessions/overleg.jsonl" --thinking low
[ "$RC" = 0 ] || fail "exit $RC" "$OUT"
expect_out 'ENV PI_BARE=1'
expect_out 'ENV PI_CONTEXT_ROLE=overleg'
expect_out 'ENV PI_SPACE_ROLE=overleg'
expect_out 'ENV OSC7577_TOKEN=<unset>'
expect_out 'PI_NATIVE_RESUME=none'

new_case "bin/pi-bare (worker) drops OSC7577_TOKEN and keeps PI_BARE + PI_WORKER"
run_clean "$BARE" OSC7577_TOKEN="$SIM_TOKEN" AGENT_SLUG=wrk1 PI_WORKER_PORT=3450 PI_WORKER_PORTS=3459 \
	-- --thinking low --session "$WORK/sessions/boss.jsonl"
[ "$RC" = 0 ] || fail "exit $RC" "$OUT"
expect_out 'ENV PI_BARE=1'
expect_out 'ENV PI_WORKER=1'
expect_out 'ENV PI_CONTEXT_ROLE=worker'
expect_out 'ENV OSC7577_TOKEN=<unset>'
expect_out 'PI_NATIVE_RESUME=none'

new_case "scripts/pi-bare drops OSC7577_TOKEN and keeps PI_BARE"
run_clean "$LEGACY_BARE" OSC7577_TOKEN="$SIM_TOKEN" -- --thinking low
[ "$RC" = 0 ] || fail "exit $RC" "$OUT"
expect_out 'ENV PI_BARE=1'
expect_out 'ENV OSC7577_TOKEN=<unset>'
expect_out 'PI_NATIVE_RESUME=none'
expect_no_out "$SIM_TOKEN"

new_case "bin/pi-sandboxed drops OSC7577_TOKEN before the sandbox exec and keeps PI_WORKER"
run_clean "$SANDBOXED" OSC7577_TOKEN="$SIM_TOKEN" -- --thinking low
[ "$RC" = 0 ] || fail "exit $RC" "$OUT"
expect_out 'SANDBOX PI_WORKER=1'
expect_out 'SANDBOX OSC7577_TOKEN=<unset>'
expect_out 'PI_NATIVE_RESUME=none'
expect_out '-- --thinking low'
expect_no_out "$SIM_TOKEN"

new_case "bin/pi-nonet drops OSC7577_TOKEN before the sandbox exec and keeps PI_WORKER + --no-net"
run_clean "$NONET" OSC7577_TOKEN="$SIM_TOKEN" -- --thinking low
[ "$RC" = 0 ] || fail "exit $RC" "$OUT"
expect_out 'SANDBOX PI_WORKER=1'
expect_out 'SANDBOX OSC7577_TOKEN=<unset>'
expect_out 'PI_NATIVE_RESUME=none'
expect_out '--no-net'
expect_out '-- --thinking low'
expect_no_out "$SIM_TOKEN"

# --- 2. scripts/agent-pane.sh runner lines: sandboxed and non-sandboxed, visible and hidden -----

# spawn_pane <label> <spawn args...> — drive the real agent-pane.sh against the stubs; leaves the
# recorded herdr-app calls in $WORK/herdr-$label.log and the hc calls in $WORK/hc-$label.log.
spawn_pane() {
	local label=$1
	shift
	printf '[]\n' >"$WORK/hc-$label.log"
	: >"$WORK/herdr-$label.log"
	SPAWN_OUT=$(PATH="$WORK/bin:$BASE_PATH" \
		FAKE_HERDR_LOG="$WORK/herdr-$label.log" \
		FAKE_HC_LOG="$WORK/hc-$label.log" \
		FAKE_HC_GET_OPAQUE=1 \
		PI_BIN="$WORK/bin/pi" \
		PISANDBOX="$WORK/bin/sandbox-stub" \
		STATE="$WORK/panes-$label.json" \
		PI_PANE_BANNER_TRIES=1 PI_PANE_BANNER_PAUSE=0 \
		bash "$PANE" "$@" 2>&1)
	SPAWN_RC=$?
}

# tab_line <label> — the command line the visible/--space tab was started with.
tab_line() {
	node -e '
		const fs = require("node:fs");
		const calls = fs.readFileSync(process.argv[1], "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
		const call = calls.find((a) => a[0] === "do" && (a[1] === "space.new" || a[1] === "tab.new"));
		if (!call) process.exit(1);
		const argv = JSON.parse(call[call.indexOf("--argv") + 1]);
		process.stdout.write(argv[2] ?? "");' "$WORK/herdr-$1.log"
}

# hidden_line <label> — the command line the hidden hc run was started with.
hidden_line() {
	node -e '
		const fs = require("node:fs");
		const calls = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
		const call = calls.find((a) => a[0] === "run");
		if (!call) process.exit(1);
		const at = call.indexOf("-lc");
		process.stdout.write(at < 0 ? "" : call[at + 1] ?? "");' "$WORK/hc-$1.log"
}

# run_line <label> <line> — run the built line for real in a clean child with a simulated token;
# leaves the child's output in $LINE_OUT.
run_line() {
	local label=$1 line=$2
	LINE_OUT=$(env -i HOME="$HOME" PATH="$BASE_PATH" PI_BIN="$WORK/bin/pi" \
		PI_BOSS_PISANDBOX="$WORK/bin/sandbox-stub" OSC7577_TOKEN="$SIM_TOKEN" \
		bash -c "$line" 2>&1)
	LINE_RC=$?
}

check_line() { # check_line <label> <line> <sandboxed:1|0> <variant>
	local label=$1 line=$2 sandboxed=$3 variant=$4
	[ -n "$line" ] || { fail "$label $variant: no runner line was built"; return; }
	case $line in
	*"unset OSC7577_TOKEN"*) pass "$label $variant: line clears OSC7577_TOKEN" ;;
	*) fail "$label $variant: line does not clear OSC7577_TOKEN" "$line" ;;
	esac
	local at_unset at_exec
	at_unset=${line%%unset OSC7577_TOKEN*}
	at_exec=${line%%exec *}
	if [ "${#at_unset}" -lt "${#at_exec}" ]; then
		pass "$label $variant: unset comes before the exec"
	else
		fail "$label $variant: unset must come before exec" "$line"
	fi
	if [ "$sandboxed" = 1 ]; then
		case $line in
		*"exec $(printf '%q' "$WORK/bin/sandbox-stub") --rw "*) pass "$label $variant: sandbox runner stays the exec target" ;;
		*) fail "$label $variant: the sandbox route is not intact" "$line" ;;
		esac
		case $line in
		*" -- -a") pass "$label $variant: pi gets only -a after --" ;;
		*) fail "$label $variant: unexpected trailing args" "$line" ;;
		esac
	else
		case $line in
		*"exec $(printf '%q' "$WORK/bin/pi") -a") pass "$label $variant: bare pi wrapper stays the exec target" ;;
		*) fail "$label $variant: the non-sandboxed route is not intact" "$line" ;;
		esac
	fi
	run_line "$label" "$line"
	if [ "$LINE_RC" != 0 ]; then fail "$label $variant: line exited $LINE_RC" "$LINE_OUT"; return; fi
	case $LINE_OUT in
	*"OSC7577_TOKEN=<unset>"*) pass "$label $variant: child has no OSC7577_TOKEN" ;;
	*) fail "$label $variant: child still has OSC7577_TOKEN" "$LINE_OUT" ;;
	esac
	case $LINE_OUT in
	*"PI_NATIVE_RESUME=none"*) pass "$label $variant: simulated pi offers no native resume" ;;
	*) fail "$label $variant: simulated pi would offer native resume" "$LINE_OUT" ;;
	esac
	case $LINE_OUT in
	*"$SIM_TOKEN"*) fail "$label $variant: the simulated token leaked" "$LINE_OUT" ;;
	*) pass "$label $variant: no token value in child output" ;;
	esac
	if [ "$sandboxed" = 1 ]; then
		case $LINE_OUT in
		*"SANDBOX PI_WORKER="*"ARGS=--rw "*) pass "$label $variant: sandbox runner reached with the writable dir" ;;
		*) fail "$label $variant: sandbox runner args changed" "$LINE_OUT" ;;
		esac
	else
		case $LINE_OUT in
		*"ARGV -a"*) pass "$label $variant: pi started with its own -a argument" ;;
		*) fail "$label $variant: pi args changed" "$LINE_OUT" ;;
		esac
	fi
}

printf '# spec\n' >"$WORK/worker.md"

new_case "agent-pane.sh visible sandboxed tab: unset before the sandbox exec"
spawn_pane vis-sbx spawn w-vis-sbx "$WORK/worker.md" --cwd "$WORK/harness" --visible --sandbox --env "OSC7577_TOKEN=$SIM_TOKEN"
[ "$SPAWN_RC" = 0 ] || fail "spawn exit $SPAWN_RC" "$SPAWN_OUT"
check_line "visible-sandboxed" "$(tab_line vis-sbx)" 1 "visible"

new_case "agent-pane.sh visible non-sandboxed tab: unset before the pi exec"
spawn_pane vis-bare spawn w-vis-bare "$WORK/worker.md" --cwd "$WORK/harness" --visible --env "OSC7577_TOKEN=$SIM_TOKEN"
[ "$SPAWN_RC" = 0 ] || fail "spawn exit $SPAWN_RC" "$SPAWN_OUT"
check_line "visible-plain" "$(tab_line vis-bare)" 0 "visible"

new_case "agent-pane.sh tab in a space (sandboxed): unset before the sandbox exec"
spawn_pane spc-sbx spawn w-spc-sbx "$WORK/worker.md" --cwd "$WORK/harness" --space harness --sandbox --env "OSC7577_TOKEN=$SIM_TOKEN"
[ "$SPAWN_RC" = 0 ] || fail "spawn exit $SPAWN_RC" "$SPAWN_OUT"
check_line "tab-sandboxed" "$(tab_line spc-sbx)" 1 "space-tab"

new_case "agent-pane.sh hidden sandboxed worker: unset before the sandbox exec"
spawn_pane hid-sbx spawn w-hid-sbx "$WORK/worker.md" --cwd "$WORK/harness" --sandbox --env "OSC7577_TOKEN=$SIM_TOKEN"
[ "$SPAWN_RC" = 0 ] || fail "spawn exit $SPAWN_RC" "$SPAWN_OUT"
check_line "hidden-sandboxed" "$(hidden_line hid-sbx)" 1 "hidden"

new_case "agent-pane.sh hidden non-sandboxed worker: unset before the pi exec"
spawn_pane hid-bare spawn w-hid-bare "$WORK/worker.md" --cwd "$WORK/harness" --env "OSC7577_TOKEN=$SIM_TOKEN"
[ "$SPAWN_RC" = 0 ] || fail "spawn exit $SPAWN_RC" "$SPAWN_OUT"
check_line "hidden-plain" "$(hidden_line hid-bare)" 0 "hidden"

# --- 3. SIMULATED own restore: the saved wrapper brings the tab back, once ---------------------

printf '{"type":"session"}\n' >"$WORK/sessions/worker.jsonl"
mkdir -p "$WORK/entries"
cat >"$WORK/entries/t7w.json" <<ENTRY
{"version":1,"terminal":"t7w","tab":"tb-w","space":"spw","mode":"plain","cwd":"$WORK/harness","session_path":"$WORK/sessions/worker.jsonl","session_id":"w1","argv":["$SANDBOXED","--thinking","high"],"labels":{"herdr.space":"spw","herdr.tab":"tb-w","where":"harness / worker"}}
ENTRY

# run_resume <hc-log> <extra env...> — the real restore script against the stub hc.
run_resume() {
	local log=$1
	shift
	printf '[]\n' >"$log"
	PATH="$WORK/bin:$BASE_PATH" \
		PI_HERDR_RESUME_DIR="$WORK/entries" \
		PI_HERDR_RESUME_SPACES="$PI_SPACE_ROOT/state/spaces" \
		PI_HERDR_RESUME_WAIT_MS=0 \
		PI_HERDR_RESUME_ENTRY_MS=0 \
		PI_HERDR_RESUME_START_MS=1500 \
		FAKE_HC_LOG="$log" \
		env "$@" node "$RESUME" >"$WORK/last-resume.log" 2>&1
}
sent_line_of() {
	node -e 'const fs=require("node:fs");const c=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));const s=c.filter(x=>x[0]==="send");process.stdout.write(s.length?s[0][2]:"")' "$1"
}
send_count_of() {
	node -e 'const fs=require("node:fs");const c=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));process.stdout.write(String(c.filter(x=>x[0]==="send").length))' "$1"
}

new_case "SIMULATED restore: saved wrapper restores, drops the token, hc gets no native resume offer"
run_resume "$WORK/hc-r1.log" OSC7577_TOKEN="$SIM_TOKEN"
RESTORE_LINE=$(sent_line_of "$WORK/hc-r1.log")
if [ "$(send_count_of "$WORK/hc-r1.log")" = 1 ]; then
	pass "the restore typed exactly one line"
else
	fail "expected one restore send" "$(cat "$WORK/last-resume.log")"
fi
case $RESTORE_LINE in
*"exec $SANDBOXED "*) pass "the restore line starts through the saved wrapper" ;;
*) fail "the restore line does not start through pi-sandboxed" "$RESTORE_LINE" ;;
esac
case $RESTORE_LINE in
*"--session $WORK/sessions/worker.jsonl"*) pass "the restore line keeps the stored session" ;;
*) fail "the restore line lost the stored session" "$RESTORE_LINE" ;;
esac
run_line restore "$RESTORE_LINE"
if [ "$LINE_RC" != 0 ]; then fail "restored line exited $LINE_RC" "$LINE_OUT"; fi
case $LINE_OUT in
*"SANDBOX PI_WORKER=1"*) pass "restored worker is the sandboxed worker" ;;
*) fail "restored worker lost its marker" "$LINE_OUT" ;;
esac
case $LINE_OUT in
*"OSC7577_TOKEN=<unset>"*) pass "restored worker has no OSC7577_TOKEN" ;;
*) fail "restored worker still has OSC7577_TOKEN" "$LINE_OUT" ;;
esac
case $LINE_OUT in
*"PI_NATIVE_RESUME=none"*) pass "simulated restored pi reports no native resume command" ;;
*) fail "simulated restored pi would report a native resume command" "$LINE_OUT" ;;
esac

new_case "SIMULATED restore: a second pass in the same boot starts nothing twice"
run_resume "$WORK/hc-r2.log" FAKE_HC_SHELL_ONLY=1 OSC7577_TOKEN="$SIM_TOKEN"
if [ "$(send_count_of "$WORK/hc-r2.log")" = 0 ]; then
	pass "no second start"
else
	fail "the second pass typed another start" "$(sent_line_of "$WORK/hc-r2.log")"
fi
case $(cat "$WORK/last-resume.log") in
*"already restored in this boot"*) pass "the per-boot mark is what stopped it" ;;
*) fail "the second pass was not stopped by the per-boot mark" "$(cat "$WORK/last-resume.log")" ;;
esac

# --- result -------------------------------------------------------------------------------------

printf '\n%d passed, %d failed (all offline, simulated with stub pi/sandbox/hc/herdr-app; nothing live)\n' "$PASS_N" "$FAIL_N"
[ "$FAIL_N" = 0 ]
