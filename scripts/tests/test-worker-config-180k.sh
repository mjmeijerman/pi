#!/usr/bin/env bash
# test-worker-config-180k — the effective 180k worker configuration reaches a worker child on
# start and on resume, end to end and offline.
#
# Bindend besluit van Mark (2026-12-29): the automatic compaction threshold for workers only is
# 180000 tokens; Werk-Boss stays 120000 and Overleg in harness stays 64000. This suite proves the
# worker value through the real start and resume paths: it runs bin/delegate spawn and
# restart_worker offline with a stub herdr-app that records ONLY `do tab.new --argv` calls into a
# per-phase log, captures the actual `tab.new --argv` command line for that phase (spawn's log is
# separate from restart_worker's fresh log, and each phase requires exactly one captured command
# whose tab name matches that phase), then runs the captured command line itself, offline, with a
# probe as the final launcher (the stubbed pi-bare executes the probe in the final process
# environment) over a Boss launch snapshot (PI_CONTEXT_MAX_TOKENS=120000). The probe checks the
# real meter configuration (context-usage-meter's readConfig), the real trigger threshold
# (context-loop-guard's policyForSession) and the actual turn_end + agent_settled compaction
# request at that boundary. A missing export in only the start or only the restart path fails
# this suite, and so does a late `exec env PI_CONTEXT_MAX_TOKENS=120000` override after the
# export. It also pins that worker markers beat an inherited Boss or Overleg role without
# AGENT_SLUG up to those same effective values, that an explicit max_context_tokens override
# still wins for workers and Boss, that Overleg in harness keeps 64000, that another space keeps
# the 16000 Overleg default, that a worker without the max-context env resolves the 180000 role
# default, and that bin/delegate's worker_context_exports clears an inherited snapshot only for
# role=worker.
#
# Synthetic state under one mktemp -d: no live settings file, session or state is touched, no
# model call, no network. Hermetic: every inherited PI_* flag, AGENT_SLUG and PI_SPACE_ROLE is
# cleared first.
set -uo pipefail
unset PI_CONTEXT_MAX_TOKENS PI_CONTEXT_ROLE PI_SPACE_ROLE PI_SPACE_SLUG PI_CONTEXT_LOOP_GUARD \
	PI_CONTEXT_USAGE_METER PI_CONTEXT_RETENTION PI_CONTEXT_READ_WINDOW PI_CONTEXT_MEMORY_WINDOW \
	PI_CONTEXT_RETRIEVAL PI_CONTEXT_SKILL_ROUTING PI_TOOL_CONTEXT_BUDGET PI_CONTEXT_SAVINGS \
	PI_WORKER PI_WORKER_PORT PI_WORKER_PORTS AGENT_SLUG PI_SPACE_ROOT PI_BOSS_ROOT \
	PI_LEGACY_BOSS_ROOT

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DELEGATE="$ROOT/bin/delegate"
SETTINGS="$ROOT/bin/context-settings"
GUARD="$ROOT/agent/extensions/context-loop-guard.ts"
METER="$ROOT/agent/extensions/context-usage-meter.ts"
for f in "$DELEGATE" "$SETTINGS" "$GUARD" "$METER"; do
	[ -e "$f" ] || {
		printf 'FATAL: %s is missing\n' "$f" >&2
		exit 1
	}
done
command -v node >/dev/null 2>&1 || {
	printf 'FATAL: node is not on PATH\n' >&2
	exit 1
}

WORK="$(mktemp -d)"
trap 'rm -rf -- "$WORK"' EXIT
export PI_SPACE_ROOT="$WORK/root"
STATE="$PI_SPACE_ROOT/state"
mkdir -p "$STATE/spaces/harness" "$STATE/spaces/demo" "$WORK/harness" "$WORK/proj" "$WORK/home" \
	"$WORK/stub" "$PI_SPACE_ROOT/bin" "$WORK/legacy/state"
# The live shape of the harness space: retention opt-out and the Overleg threshold only; no
# max_context_tokens anywhere in the synthetic global/space files (as in live state/).
printf '{"name":"harness","id":"sp1","project":"%s"}\n' "$WORK/harness" >"$STATE/spaces/harness/space.json"
printf '{"retention":0,"overleg_max_context_tokens":64000}\n' >"$STATE/spaces/harness/context-settings.json"
printf '{"name":"demo","id":"sp2","project":"%s"}\n' "$WORK/proj" >"$STATE/spaces/demo/space.json"

# Offline stubs for the tab launcher and its shell helpers: bin/delegate spawn and restart_worker
# call these for real, and herdr-app records the exact --argv JSON of every tab.new it is asked
# to open. HERDR_ARGV_LOG names the per-phase capture file: the stub records ONLY
# `do tab.new --argv` calls, one argv JSON per line, plus the full tab.new args in
# `${HERDR_ARGV_LOG}.meta` so the test can require the tab name of that phase.
cat >"$WORK/stub/herdr-app" <<'STUB'
#!/usr/bin/env bash
if [ "$1 $2" = "do tab.new" ]; then
	printf '%s\n' "$*" >>"${HERDR_ARGV_LOG}.meta"
	for ((i = 1; i <= $#; i++)); do
		if [ "${!i}" = --argv ]; then
			j=$((i + 1))
			printf '%s\n' "${!j}" >>"$HERDR_ARGV_LOG"
		fi
	done
fi
case "$1 $2" in
"do tab.new") printf '{"space":"sp1","tab":"tb2","pane":"p2","terminal":"t2"}\n' ;;
"do space.new") printf '{"space":"sp1","tab":"tb1","pane":"p1","terminal":"t1"}\n' ;;
"do tab.close") printf '{}\n' ;;
"ls "*) printf '{"spaces":[{"id":"sp1","name":"harness"}]}\n' ;;
*) printf '{}\n' ;;
esac
STUB
cat >"$WORK/stub/hc" <<'STUB'
#!/usr/bin/env bash
case "$1" in
ls) printf '{"terminals":[{"address":"t2","state":"live"}]}\n' ;;
read) printf 'escape interrupt\n' ;;
get) printf '{"state":"live","status":"working","turn":1,"foreground":{"argv":["pi"]}}\n' ;;
keys | send) exit 0 ;;
*) printf '{}\n' ;;
esac
STUB
cat >"$WORK/stub/gh" <<'STUB'
#!/usr/bin/env bash
printf '[]\n'
STUB
cat >"$PI_SPACE_ROOT/bin/jev" <<'STUB'
#!/usr/bin/env bash
case "$1" in
plan) printf '{"mode":"bare","route":"remote","thinking":"medium","reason":"stub jev","answered":{"mode":"bare","route":"remote","thinking":"medium"}}\n' ;;
*) printf '{}\n' ;;
esac
STUB
# pi-bare is the final launcher the captured tab command execs: when the test sets
# WORKER_CONFIG_PROBE=1 it becomes the probe, running in the exact environment the tab command
# produced (after every export, unset and exec argument), so a late override is measured.
cat >"$PI_SPACE_ROOT/bin/pi-bare" <<'STUB'
#!/usr/bin/env bash
if [ "${WORKER_CONFIG_PROBE:-}" = 1 ]; then
	exec node "$PROBE" "$GUARD" "$METER" "$PWD" "$PROBE_SESSION"
fi
exit 0
STUB
chmod +x "$WORK/stub/"* "$PI_SPACE_ROOT/bin/"*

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

# A Boss tab's inherited launch snapshot: the seven saving flags, the retention opt-out and the
# 120000 max-context snapshot pi-bare exported for the Boss. This is what a worker tab inherits
# from the herdr environment; it is not a worker override.
boss_env=(
	"HOME=$WORK/home"
	"PATH=$WORK/stub:$PI_SPACE_ROOT/bin:$PATH"
	"PI_SPACE_ROOT=$PI_SPACE_ROOT"
	PI_TOOL_CONTEXT_BUDGET=1
	PI_CONTEXT_USAGE_METER=1
	PI_CONTEXT_READ_WINDOW=1
	PI_CONTEXT_MEMORY_WINDOW=1
	PI_CONTEXT_RETRIEVAL=1
	PI_CONTEXT_LOOP_GUARD=1
	PI_CONTEXT_SKILL_ROUTING=1
	PI_CONTEXT_RETENTION=0
	PI_CONTEXT_MAX_TOKENS=120000
)
# The extra environment a Boss shell needs to run the offline delegate start and restart paths.
delegate_env=(
	"${boss_env[@]}"
	"PI_BOSS_ROOT=$PI_SPACE_ROOT"
	"PI_LEGACY_BOSS_ROOT=$WORK/legacy"
	"DELEGATE_POLL_SECONDS=0"
	"PI_TASK_VERIFY_TRIES=2"
	"PI_TASK_VERIFY_PAUSE=0"
	"PI_WAIT_TICK=0"
)

# The probe runs inside the child and reports the real effective values, not the export text:
# the meter's readConfig limits, the guard's policyForSession threshold, and whether the actual
# turn_end + agent_settled path requests a compaction just below and exactly at that threshold.
cat >"$WORK/probe.mjs" <<'JS'
import { pathToFileURL } from "node:url";

const [guardPath, meterPath, cwd, sessionFile] = process.argv.slice(2);
const guard = await import(pathToFileURL(guardPath).href);
const meter = await import(pathToFileURL(meterPath).href);

function ctxOf(tokens) {
	const ctx = {
		cwd,
		model: { contextWindow: 400000 },
		ui: { notify() {}, setStatus() {} },
		isIdle: () => true,
		hasPendingMessages: () => false,
		getContextUsage: () => (tokens === null ? undefined : { tokens }),
		sessionManager: {
			getSessionId: () => "probe-session",
			getBranch: () => [],
			getEntries: () => [],
			getSessionFile: () => sessionFile,
			getCwd: () => cwd,
		},
	};
	return ctx;
}

const policy = guard.policyForSession(ctxOf(0), process.env);
const threshold = policy.thresholdTokens;
const cfg = meter.readConfig(process.env);

async function compactionsAt(tokens) {
	const handlers = new Map();
	const pi = {
		on(event, fn) {
			if (!handlers.has(event)) handlers.set(event, []);
			handlers.get(event).push(fn);
		},
		registerCommand() {},
		sendMessage() {},
	};
	guard.default(pi, {});
	const calls = [];
	const ctx = ctxOf(tokens);
	ctx.compact = (opts) => calls.push(opts ?? {});
	const emit = async (event, payload) => {
		for (const fn of handlers.get(event) ?? []) await fn(payload, ctx);
	};
	await emit("turn_end", { entries: [], continue: false, outcome: "completed" });
	await emit("agent_settled", { type: "agent_settled", aborted: false });
	return calls.length;
}

const below = await compactionsAt(threshold - 1);
const at = await compactionsAt(threshold);
process.stdout.write(
	JSON.stringify({
		threshold,
		meterInput: cfg.limits.input,
		meterTotal: cfg.limits.total,
		below,
		at,
	}) + "\n",
);
JS

# child.sh <exports-file|-> <cwd> <session-file> — the clean child: inherits whatever the caller
# passed, applies the export segment from the real tab command (if any), then runs the probe.
cat >"$WORK/child.sh" <<'SH'
#!/usr/bin/env bash
set -uo pipefail
exports=$1
[ "$exports" = "-" ] || . "$exports"
cd "$2" || exit 2
exec node "$PROBE" "$GUARD" "$METER" "$2" "$3"
SH
chmod +x "$WORK/child.sh"

# worker_exports <space> <role> [VAR=VALUE ...] — the real bin/delegate helper, called from the
# Boss environment exactly as spawn and restart call it, and printed as the export segment the
# tab command runs. Extra VAR=VALUE pairs override the Boss snapshot for that one call.
worker_exports() {
	local space=$1 role=$2
	shift 2
	env -i "${boss_env[@]}" "$@" bash -c 'source "$1" && worker_context_exports "$2" "$3"' _ \
		"$DELEGATE" "$space" "$role" 2>"$WORK/err" || return 1
}

# settings_env <with-boss-max:1|0> <space> <role> — bin/context-settings env from the Boss
# snapshot with or without its inherited PI_CONTEXT_MAX_TOKENS, as the launch paths call it.
settings_env() {
	local with_max=$1 space=$2 role=$3 item
	local -a base=()
	for item in "${boss_env[@]}"; do
		if [ "$with_max" = 0 ] && [ "$item" = "PI_CONTEXT_MAX_TOKENS=120000" ]; then continue; fi
		base+=("$item")
	done
	env -i "${base[@]}" PI_SPACE_ROOT="$PI_SPACE_ROOT" "$SETTINGS" env --space "$space" --role "$role" 2>"$WORK/err"
}

# argv_command <captured-argv-json> — the full shell command string from the captured
# `tab.new --argv` JSON array (the element that does the work: contains ` && exec `).
argv_command() {
	ARGV="$1" node -e '
		const argv = JSON.parse(process.env.ARGV);
		const line = argv.find((s) => typeof s === "string" && s.includes(" && exec "));
		if (!line) process.exit(1);
		process.stdout.write(line + "\n");
	'
}

# command_ctx_exports <command-string> — only the unset/context-settings statements of the
# captured command, for the conflict case that supplies an inherited role and worker markers
# without AGENT_SLUG. Start and resume are proved by executing the full captured command below,
# not by this partial extraction.
command_ctx_exports() {
	CMD="$1" node -e '
		const parts = process.env.CMD.split(" && ");
		const keep = parts.filter((p) => /^(unset|export PI_CONTEXT_|: )/.test(p));
		process.stdout.write(keep.join(" && ") + "\n");
	'
}

# probe_values <probe-json> <threshold> <meter> — "ok" or the list of wrong effective values.
probe_values() {
	OUT="$1" WANT_THRESHOLD="$2" WANT_METER="$3" node -e '
		const j = JSON.parse(process.env.OUT);
		const want = { threshold: Number(process.env.WANT_THRESHOLD), meter: Number(process.env.WANT_METER) };
		const wrong = [];
		if (j.threshold !== want.threshold) wrong.push(`threshold ${j.threshold} != ${want.threshold}`);
		if (j.meterInput !== want.meter) wrong.push(`meter input ${j.meterInput} != ${want.meter}`);
		if (j.meterTotal !== want.meter) wrong.push(`meter total ${j.meterTotal} != ${want.meter}`);
		if (j.below !== 0) wrong.push(`compaction below the threshold: ${j.below}`);
		if (j.at !== 1) wrong.push(`no compaction at the threshold: ${j.at}`);
		if (wrong.length === 0) process.stdout.write("ok");
		else process.stdout.write(wrong.join("; "));
	' 2>&1
}

# tab_probe <cmd-file> <session-file> <with-boss-max:1|0> [VAR=VALUE ...] — run the captured tab
# command line itself (`cd`, exports, unsets and `exec`) in a clean child environment; the
# stubbed pi-bare it execs is the probe, so the measured environment is the final process
# environment after every statement and exec argument in the command.
tab_probe() {
	local cmd_file=$1 session=$2 with_max=$3
	shift 3
	local item
	local -a base=()
	for item in "${boss_env[@]}"; do
		if [ "$with_max" = 0 ] && [ "$item" = "PI_CONTEXT_MAX_TOKENS=120000" ]; then continue; fi
		base+=("$item")
	done
	env -i "${base[@]}" "$@" \
		PROBE="$WORK/probe.mjs" GUARD="$GUARD" METER="$METER" \
		PROBE_SESSION="$session" WORKER_CONFIG_PROBE=1 \
		bash "$cmd_file" 2>"$WORK/err"
}

# run_tab_command <cmd-file> <session-file> <threshold> <meter> <with-boss-max:1|0> [VAR=VALUE ...]
run_tab_command() {
	local cmd_file=$1 session=$2 threshold=$3 meter=$4 with_max=$5
	shift 5
	local out got
	out=$(tab_probe "$cmd_file" "$session" "$with_max" "$@")
	if [ -z "$out" ]; then
		fail "the tab command child produced no probe output" "stderr: $(cat "$WORK/err")"
		return
	fi
	got=$(probe_values "$out" "$threshold" "$meter")
	if [ "$got" = "ok" ]; then
		pass "tab command env: threshold $threshold, meter input+total $meter, 0 just below and 1 at the threshold"
	else
		fail "tab command child values: $got" "probe: $out" "stderr: $(cat "$WORK/err")"
	fi
}

# run_child <exports-file|-> <cwd> <session-file> <threshold> <meter> <with-boss-max:1|0> [VAR=VALUE ...]
# Runs the probe in a clean child that starts from the Boss snapshot (optionally without its
# PI_CONTEXT_MAX_TOKENS snapshot) plus the worker tab's own markers and exports, and checks the
# four effective values: the guard threshold, the meter input and total limits, and 0 compactions
# just below the threshold and exactly 1 at it.
run_child() {
	local exports=$1 cwd=$2 session=$3 threshold=$4 meter=$5 with_max=$6
	shift 6
	local item
	local -a base=()
	for item in "${boss_env[@]}"; do
		if [ "$with_max" = 0 ] && [ "$item" = "PI_CONTEXT_MAX_TOKENS=120000" ]; then continue; fi
		base+=("$item")
	done
	local out
	out=$(env -i "${base[@]}" "$@" \
		PROBE="$WORK/probe.mjs" GUARD="$GUARD" METER="$METER" \
		bash "$WORK/child.sh" "$exports" "$cwd" "$session" 2>"$WORK/err")
	if [ -z "$out" ]; then
		fail "the clean child produced no probe output" "stderr: $(cat "$WORK/err")"
		return
	fi
	local got
	got=$(probe_values "$out" "$threshold" "$meter")
	if [ "$got" = "ok" ]; then
		pass "child: threshold $threshold, meter input+total $meter, 0 just below and 1 at the threshold"
	else
		fail "child values: $got" "probe: $out" "stderr: $(cat "$WORK/err")"
	fi
}

# ---------------------------------------------------------------- start path --
new_case 'start: the real spawn tab command gives a worker child trigger and meter 180000'
start_arglog="$WORK/spawn.argv.log"
rm -f "$start_arglog" "$start_arglog.meta"
spawn_rc=0
spawn_out=$(env -i "${delegate_env[@]}" HERDR_ARGV_LOG="$start_arglog" "$DELEGATE" spawn wstart --space harness --cwd "$WORK/harness" \
	--paths a.txt "write one line in b.txt" 2>"$WORK/err") || spawn_rc=$?
if [ "$spawn_rc" = 0 ] && grep -q '"slug":"wstart"' <<<"$spawn_out"; then
	pass 'delegate spawn completed offline and returned the worker record'
else
	fail "delegate spawn failed (exit $spawn_rc)" "$spawn_out" "stderr: $(cat "$WORK/err")"
fi
if [ "$(wc -l <"$start_arglog" 2>/dev/null | tr -d ' ')" = 1 ] && grep -q '^do tab.new --name wstart ' "$start_arglog.meta" 2>/dev/null; then
	pass 'the spawn phase captured exactly one tab.new --argv, named wstart'
else
	fail 'the spawn phase did not yield one unambiguous tab.new --argv for wstart' "$(cat "$start_arglog.meta" 2>/dev/null)"
fi
start_argv=$(sed -n '1p' "$start_arglog" 2>/dev/null || true)
start_cmd_file="$WORK/start.cmd.sh"
if [ -n "$start_argv" ] && argv_command "$start_argv" >"$start_cmd_file" 2>"$WORK/err" && [ -s "$start_cmd_file" ]; then
	pass 'the spawn tab.new argv carried a full command line ending in exec'
else
	fail 'the spawn tab.new argv had no full command line' "$start_argv" "stderr: $(cat "$WORK/err")"
	: >"$start_cmd_file"
fi
case $(cat "$start_cmd_file") in
*'export PI_CONTEXT_MAX_TOKENS=180000'*) pass 'the spawn tab command exports the worker max-context 180000' ;;
*) fail 'the spawn tab command does not export 180000' "$(cat "$start_cmd_file")" ;;
esac
run_tab_command "$start_cmd_file" "$WORK/worker.jsonl" 180000 180000 1

# --------------------------------------------------------------- resume path --
new_case 'resume: the real restart_worker tab command gives a worker child trigger and meter 180000'
# A fresh per-phase capture: only restart_worker writes here, and only a do tab.new --argv is
# recorded, so a spawn capture can never stand in for the resume command.
resume_arglog="$WORK/resume.argv.log"
rm -f "$resume_arglog" "$resume_arglog.meta"
resume_rc=0
resume_out=$(env -i "${delegate_env[@]}" HERDR_ARGV_LOG="$resume_arglog" bash -c 'slug=$2; . "$1"; use_space harness; restart_worker "$slug" 1' \
	"$ROOT/bin/context-settings" "$DELEGATE" wstart 2>"$WORK/err") || resume_rc=$?
if [ "$resume_rc" = 0 ]; then
	pass 'restart_worker completed offline for the recorded worker'
else
	fail "restart_worker failed (exit $resume_rc)" "$resume_out" "stderr: $(cat "$WORK/err")"
fi
if [ "$(wc -l <"$resume_arglog" 2>/dev/null | tr -d ' ')" = 1 ] && grep -q '^do tab.new --name wstart-r1 ' "$resume_arglog.meta" 2>/dev/null; then
	pass 'the resume phase captured exactly one tab.new --argv from restart_worker, named wstart-r1'
else
	fail 'the resume phase did not yield one unambiguous restart_worker tab.new --argv' "$(cat "$resume_arglog.meta" 2>/dev/null)"
fi
resume_argv=$(sed -n '1p' "$resume_arglog" 2>/dev/null || true)
resume_cmd_file="$WORK/resume.cmd.sh"
if [ -n "$resume_argv" ] && argv_command "$resume_argv" >"$resume_cmd_file" 2>"$WORK/err" && [ -s "$resume_cmd_file" ]; then
	pass 'the restart tab.new argv carried a full command line ending in exec'
else
	fail 'the restart tab.new argv had no full command line' "$resume_argv" "stderr: $(cat "$WORK/err")"
	: >"$resume_cmd_file"
fi
case $(cat "$resume_cmd_file") in
*'export PI_CONTEXT_MAX_TOKENS=180000'*) pass 'the restart tab command exports the worker max-context 180000' ;;
*) fail 'the restart tab command does not export 180000' "$(cat "$resume_cmd_file")" ;;
esac
run_tab_command "$resume_cmd_file" "$WORK/worker.jsonl" 180000 180000 1

# ------------------------------------------- late override at exec (negative test) --
new_case 'a late max-context override after the export is rejected at the final exec'
late_cmd="$WORK/late-override.cmd.sh"
printf 'cd %q && export AGENT_SLUG=w1 PI_WORKER_PORT=3410 PI_WORKER_PORTS=3419 && export PI_CONTEXT_MAX_TOKENS=180000 && exec env PI_CONTEXT_MAX_TOKENS=120000 %q --thinking medium -a\n' \
	"$WORK/harness" "$PI_SPACE_ROOT/bin/pi-bare" >"$late_cmd"
late_out=$(tab_probe "$late_cmd" "$WORK/worker.jsonl" 1)
if [ -z "$late_out" ]; then
	fail 'the late-override command produced no probe output' "stderr: $(cat "$WORK/err")"
else
	got_low=$(probe_values "$late_out" 120000 120000)
	got_want=$(probe_values "$late_out" 180000 180000)
	if [ "$got_low" = "ok" ]; then
		pass 'the late exec env override reaches the final process (120000)'
	else
		fail 'the late exec override did not reach the probe' "$late_out"
	fi
	case $got_want in
	ok) fail 'a late exec PI_CONTEXT_MAX_TOKENS=120000 override was accepted as 180000' "$late_out" ;;
	*) pass "the full-command assertion rejects the late override: $got_want" ;;
	esac
fi

# ------------------------------------------- conflicting inherited roles (no AGENT_SLUG) --
new_case 'worker markers beat an inherited Boss or Overleg role without AGENT_SLUG, in meter and trigger'
# No PI_CONTEXT_MAX_TOKENS in the child at all: the 180000 must come from the worker role default
# in both the guard and the meter, never 120000 (Boss) or 64000 (harness Overleg from the file).
run_child - "$WORK/harness" "$WORK/worker.jsonl" 180000 180000 0 \
	PI_CONTEXT_ROLE=boss PI_SPACE_ROLE=boss PI_WORKER=1
run_child - "$WORK/harness" "$WORK/worker.jsonl" 180000 180000 0 \
	PI_CONTEXT_ROLE=boss PI_SPACE_ROLE=boss PI_WORKER_PORT=3410 PI_WORKER_PORTS=3419
run_child - "$WORK/harness" "$WORK/worker.jsonl" 180000 180000 0 \
	PI_CONTEXT_ROLE=overleg PI_SPACE_ROLE=overleg PI_WORKER=1
run_child - "$WORK/harness" "$WORK/worker.jsonl" 180000 180000 0 \
	PI_CONTEXT_ROLE=overleg PI_SPACE_ROLE=overleg PI_WORKER_PORT=3410 PI_WORKER_PORTS=3419
# And with the real spawn tab's context export applied on top of an inherited Overleg role: the
# guard must use the worker role (export 180000), not the Overleg settings (harness 64000).
ctx_exports="$WORK/spawn.ctx.sh"
if command_ctx_exports "$(cat "$start_cmd_file")" >"$ctx_exports" 2>"$WORK/err" && [ -s "$ctx_exports" ]; then
	run_child "$ctx_exports" "$WORK/harness" "$WORK/worker.jsonl" 180000 180000 1 \
		PI_CONTEXT_ROLE=overleg PI_SPACE_ROLE=overleg PI_WORKER_PORT=3410 PI_WORKER_PORTS=3419
else
	fail 'could not extract the context export from the spawn tab command' "$(cat "$start_cmd_file")" "stderr: $(cat "$WORK/err")"
fi

# ------------------------------------------------------ role-limited env reset (N1) --
new_case 'worker_context_exports clears an inherited snapshot only for role=worker'
boss_oneoff_rc=0
boss_oneoff=$(worker_exports harness boss PI_CONTEXT_MAX_TOKENS=150000) || boss_oneoff_rc=$?
if [ "$boss_oneoff_rc" != 0 ]; then
	fail "worker_context_exports failed for role=boss (exit $boss_oneoff_rc)" "stderr: $(cat "$WORK/err")"
elif [ -z "$boss_oneoff" ]; then
	fail 'boss export produced no export segment at all' "stderr: $(cat "$WORK/err")"
elif [[ $boss_oneoff == *PI_CONTEXT_MAX_TOKENS* ]]; then
	fail 'boss export ignored the inherited one-off max-context env' "$boss_oneoff"
else
	pass 'boss export keeps the inherited one-off max-context env (no reset for non-worker roles)'
fi
worker_oneoff_rc=0
worker_oneoff=$(worker_exports harness worker PI_CONTEXT_MAX_TOKENS=150000) || worker_oneoff_rc=$?
if [ "$worker_oneoff_rc" != 0 ]; then
	fail "worker_context_exports failed for role=worker (exit $worker_oneoff_rc)" "stderr: $(cat "$WORK/err")"
elif [[ $worker_oneoff == *'export PI_CONTEXT_MAX_TOKENS=180000'* ]]; then
	pass 'worker export still clears the spawning shell snapshot and exports 180000'
else
	fail 'worker export did not clear the one-off snapshot' "$worker_oneoff"
fi

# ------------------------------------------------------------ Boss unchanged --
new_case 'Boss stays at 120000 through the same central exports'
boss_seg=$(settings_env 0 harness boss)
case $boss_seg in
*'export PI_CONTEXT_MAX_TOKENS=120000'*) pass 'Boss exports 120000' ;;
*) fail 'Boss exports are not 120000' "$boss_seg" "stderr: $(cat "$WORK/err")" ;;
esac
printf '%s\n' "$boss_seg" >"$WORK/boss.exports.sh"
run_child "$WORK/boss.exports.sh" "$WORK/harness" "$WORK/boss.jsonl" 120000 120000 1 PI_CONTEXT_ROLE=boss
run_child - "$WORK/harness" "$WORK/boss.jsonl" 120000 120000 1 PI_CONTEXT_ROLE=boss

# ------------------------------------------------------ Overleg and other spaces --
new_case 'Overleg in harness stays at 64000 and another space keeps the 16000 Overleg default'
over_seg=$(settings_env 0 harness overleg)
case $over_seg in
*'export PI_CONTEXT_MAX_TOKENS=64000'*) pass 'harness Overleg exports 64000' ;;
*) fail 'harness Overleg exports are not 64000' "$over_seg" "stderr: $(cat "$WORK/err")" ;;
esac
printf '%s\n' "$over_seg" >"$WORK/overleg.exports.sh"
run_child "$WORK/overleg.exports.sh" "$WORK/harness" "$WORK/overleg.jsonl" 64000 64000 1 PI_CONTEXT_ROLE=overleg
demo_seg=$(settings_env 0 demo overleg)
case $demo_seg in
*'export PI_CONTEXT_MAX_TOKENS=16000'*) pass 'another space keeps the 16000 Overleg default' ;;
*) fail 'demo Overleg exports are not 16000' "$demo_seg" "stderr: $(cat "$WORK/err")" ;;
esac
printf '%s\n' "$demo_seg" >"$WORK/demo-overleg.exports.sh"
# Overleg ignores the inherited max-context env and reads the live settings: the probe child
# carries the 64000/16000 exports and PI_CONTEXT_ROLE=overleg, and the live file is what wins.
run_child "$WORK/demo-overleg.exports.sh" "$WORK/proj" "$WORK/overleg.jsonl" 16000 16000 1 PI_CONTEXT_ROLE=overleg

# --------------------------------------------------------- explicit override --
new_case 'an explicit max_context_tokens override wins for workers and Boss, then reverts'
"$SETTINGS" set max_context_tokens 150000 --space harness >/dev/null 2>"$WORK/err" || fail 'could not set the explicit override' "stderr: $(cat "$WORK/err")"
seg_override=$(worker_exports harness worker)
case $seg_override in
*'export PI_CONTEXT_MAX_TOKENS=150000'*) pass 'the worker export segment carries the explicit 150000 override' ;;
*) fail 'the explicit override did not reach the worker export segment' "$seg_override" ;;
esac
printf '%s\n' "$seg_override" >"$WORK/override.exports.sh"
run_child "$WORK/override.exports.sh" "$WORK/harness" "$WORK/worker.jsonl" 150000 150000 1 \
	AGENT_SLUG=w1 PI_WORKER=1 PI_WORKER_PORT=3410 PI_WORKER_PORTS=3419
boss_override=$(settings_env 0 harness boss)
printf '%s\n' "$boss_override" >"$WORK/boss-override.exports.sh"
run_child "$WORK/boss-override.exports.sh" "$WORK/harness" "$WORK/boss.jsonl" 150000 150000 1 PI_CONTEXT_ROLE=boss
"$SETTINGS" unset max_context_tokens --space harness >/dev/null 2>"$WORK/err" || fail 'could not unset the explicit override' "stderr: $(cat "$WORK/err")"
seg_after=$(worker_exports harness worker)
case $seg_after in
*'export PI_CONTEXT_MAX_TOKENS=180000'*) pass 'without the override the worker export returns to 180000' ;;
*) fail 'without the override the worker export did not return to 180000' "$seg_after" ;;
esac
boss_after=$(settings_env 0 harness boss)
case $boss_after in
*'export PI_CONTEXT_MAX_TOKENS=120000'*) pass 'without the override Boss returns to 120000' ;;
*) fail 'without the override Boss did not return to 120000' "$boss_after" ;;
esac

# --------------------------------------------------- worker role default, no env --
new_case 'a worker without the max-context env resolves the 180000 role default for guard and meter'
run_child - "$WORK/harness" "$WORK/worker.jsonl" 180000 180000 0 \
	AGENT_SLUG=w1 PI_WORKER=1 PI_WORKER_PORT=3410 PI_WORKER_PORTS=3419

printf '\n%s: %d passed, %d failed\n' "${0##*/}" "$PASS_N" "$FAIL_N"
[ "$FAIL_N" -eq 0 ]
