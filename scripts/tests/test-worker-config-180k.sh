#!/usr/bin/env bash
# test-worker-config-180k — the effective 180k worker configuration reaches a worker child on
# start and on resume, end to end and offline.
#
# Bindend besluit van Mark (2026-12-29): the automatic compaction threshold for workers only is
# 180000 tokens; Werk-Boss stays 120000 and Overleg in harness stays 64000. This suite proves the
# worker value through the real start and resume exports (bin/delegate's worker_context_exports ->
# bin/context-settings), applied in a clean child that inherits a Boss launch snapshot
# (PI_CONTEXT_MAX_TOKENS=120000), up to the real meter configuration (context-usage-meter's
# readConfig), the real trigger threshold (context-loop-guard's policyForSession) and the actual
# turn_end + agent_settled compaction request at that boundary. It also pins that an explicit
# max_context_tokens override still wins for workers and Boss, that Overleg in harness keeps
# 64000, that another space keeps the 16000 Overleg default, and that a worker without the
# max-context env resolves the 180000 role default.
#
# Synthetic state under one mktemp -d: no live settings file, session or state is touched, no
# model call, no network. Hermetic: every inherited PI_* flag and AGENT_SLUG is cleared first.
set -uo pipefail
unset PI_CONTEXT_MAX_TOKENS PI_CONTEXT_ROLE PI_SPACE_SLUG PI_CONTEXT_LOOP_GUARD PI_CONTEXT_USAGE_METER \
	PI_CONTEXT_RETENTION PI_CONTEXT_READ_WINDOW PI_CONTEXT_MEMORY_WINDOW PI_CONTEXT_RETRIEVAL \
	PI_CONTEXT_SKILL_ROUTING PI_TOOL_CONTEXT_BUDGET PI_CONTEXT_SAVINGS PI_WORKER \
	PI_WORKER_PORT PI_WORKER_PORTS AGENT_SLUG PI_SPACE_ROOT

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
mkdir -p "$STATE/spaces/harness" "$STATE/spaces/demo" "$WORK/harness" "$WORK/proj" "$WORK/home"
# The live shape of the harness space: retention opt-out and the Overleg threshold only; no
# max_context_tokens anywhere in the synthetic global/space files (as in live state/).
printf '{"name":"harness","project":"%s"}\n' "$WORK/harness" >"$STATE/spaces/harness/space.json"
printf '{"retention":0,"overleg_max_context_tokens":64000}\n' >"$STATE/spaces/harness/context-settings.json"
printf '{"name":"demo","project":"%s"}\n' "$WORK/proj" >"$STATE/spaces/demo/space.json"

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
	"PATH=$PATH"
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
# passed, applies the worker tab's export segment (if any), then runs the probe.
cat >"$WORK/child.sh" <<'SH'
#!/usr/bin/env bash
set -uo pipefail
exports=$1
[ "$exports" = "-" ] || . "$exports"
cd "$2" || exit 2
exec node "$PROBE" "$GUARD" "$METER" "$2" "$3"
SH
chmod +x "$WORK/child.sh"

# worker_exports <space> <role> — the real bin/delegate helper, called from the Boss environment
# exactly as spawn and restart call it, and printed as the export segment the tab command runs.
worker_exports() {
	local space=$1 role=$2
	env -i "${boss_env[@]}" bash -c 'source "$1" && worker_context_exports "$2" "$3"' _ \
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
	got=$(OUT="$out" WANT_THRESHOLD="$threshold" WANT_METER="$meter" node -e '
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
	' 2>&1)
	if [ "$got" = "ok" ]; then
		pass "child: threshold $threshold, meter input+total $meter, 0 just below and 1 at the threshold"
	else
		fail "child values: $got" "probe: $out" "stderr: $(cat "$WORK/err")"
	fi
}

# ---------------------------------------------------------------- start path --
new_case 'start: a worker child from a Boss env gets trigger and meter 180000'
seg=$(worker_exports harness worker)
if [ -n "$seg" ]; then pass 'worker_context_exports produced an export segment'; else fail 'worker_context_exports produced nothing'; fi
case $seg in
*'export PI_CONTEXT_MAX_TOKENS=180000'*) pass 'the worker export segment names 180000' ;;
*) fail 'the worker export segment does not override the inherited Boss 120000 with 180000' "$seg" ;;
esac
printf '%s\n' "$seg" >"$WORK/worker.exports.sh"
run_child "$WORK/worker.exports.sh" "$WORK/harness" "$WORK/worker.jsonl" 180000 180000 1 \
	AGENT_SLUG=w1 PI_WORKER=1 PI_WORKER_PORT=3410 PI_WORKER_PORTS=3419

# --------------------------------------------------------------- resume path --
new_case 'resume: the restart path carries the same effective worker exports'
spawn_body=$(awk '/^cmd_spawn\(\) \{/,/^\}/' "$DELEGATE")
restart_body=$(awk '/^restart_worker\(\) \{/,/^\}/' "$DELEGATE")
case $spawn_body in
*'ctx_exports=$(worker_context_exports "$SPACE" worker)'*) pass 'spawn builds the worker ctx exports from worker_context_exports' ;;
*) fail 'spawn does not use worker_context_exports "$SPACE" worker' ;;
esac
case $restart_body in
*'ctx_exports=$(worker_context_exports "$SPACE" worker)'*) pass 'restart builds the worker ctx exports from worker_context_exports' ;;
*) fail 'restart does not use worker_context_exports "$SPACE" worker' ;;
esac
seg_resume=$(worker_exports harness worker)
printf '%s\n' "$seg_resume" >"$WORK/resume.exports.sh"
run_child "$WORK/resume.exports.sh" "$WORK/harness" "$WORK/worker.jsonl" 180000 180000 1 \
	AGENT_SLUG=w1 PI_WORKER=1 PI_WORKER_PORT=3420 PI_WORKER_PORTS=3429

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
